import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createConnection, createServer as createNetServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { storeCredential } from '../../../src/index.ts';
import { createHostLoop } from '../src/host/loop.ts';
import {
  hostSocketPath,
  requestHostStatus,
  startHostStatusServer,
  type HostStatusResponse,
} from '../src/host/server.ts';
import { HOST_POLICY_SNAPSHOT_ENV } from '../src/host/snapshot.ts';
import { deriveHostShiftId6 } from '../src/host/validator.ts';
import type { HubClient } from '../src/hub/client.ts';
import type { HubManagedHostShiftSummary, HubManagedHostSummary } from '../src/hub/types.ts';
import {
  runCrewEdit,
  runEnd,
  runList,
  runStart,
  runStatus,
  shouldBypassHostDelegation,
  parseStartArgs,
} from '../src/roles/shift.ts';
import { shiftSocketPath } from '../src/shift/client.ts';
import type { ShiftStatus } from '../src/shift/protocol.ts';
import { shiftSocketAddress } from '../src/shift/socket-address.ts';
import { hostShiftDir, managedShiftStateDir, resolveStateDir } from '../src/shift/state.ts';
import { strippedOwenloopEnv } from './helpers/ambient-env.ts';

/**
 * Create a temporary directory under `os.tmpdir()` and run `fn` with `cwd`
 * inside that directory so `shiftSocketAddress()` always yields a short
 * relative Unix socket path well within macOS's 104-byte `sun_path` limit,
 * even when `TMPDIR` under `OWENLOOP_COMMAND_SANDBOX=1` is long.
 */
async function withTempSocketRoot<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const prevCwd = process.cwd();
  process.chdir(dir);
  try {
    return await fn(dir);
  } finally {
    process.chdir(prevCwd);
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeTestEnv(root: string, extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const configDir = join(root, 'c');
  mkdirSync(configDir, { recursive: true });
  return {
    ...strippedOwenloopEnv(),
    HOME: root,
    XDG_STATE_HOME: root,
    OWENLOOP_CONFIG_DIR: configDir,
    OWENLOOP_NO_KEYCHAIN: '1',
    ...extra,
  };
}

async function startFakeShiftSocket(opts: {
  stateDir: string;
  name: string;
  crews: string[];
  origin: string;
  hostManaged: boolean;
  onEnd?: () => void;
}): Promise<{ close(): Promise<void> }> {
  mkdirSync(opts.stateDir, { recursive: true });
  const sockPath = shiftSocketPath(opts.stateDir);
  const status: ShiftStatus = {
    name: opts.name,
    shift_id: `shf_${opts.name.replace(/[^a-z0-9]/gi, '').padEnd(8, '0')}`,
    origin: opts.origin,
    serve_crews: opts.crews,
    cap: 4,
    free: 4,
    running: 0,
    agent_ceiling: 2,
    attended_at: null,
    started_at: Date.now(),
    last_poll_at: Date.now(),
    cycles_completed: 1,
    in_flight: [],
  };

  const connections = new Set<Socket>();
  const server = createNetServer((socket) => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const line = buf.slice(0, nl).trim();
      let req: { op?: string } = {};
      try {
        req = JSON.parse(line) as { op?: string };
      } catch {
        socket.end(`${JSON.stringify({ error: 'bad json' })}\n`);
        return;
      }
      if (req.op === 'status') {
        socket.end(`${JSON.stringify(status)}\n`);
        return;
      }
      if (req.op === 'end') {
        if (opts.hostManaged) {
          socket.end(`${JSON.stringify({ error: 'controlToken required for host-managed shift' })}\n`);
          return;
        }
        opts.onEnd?.();
        socket.end(`${JSON.stringify({ ok: true, ended: true })}\n`);
        return;
      }
      socket.end(`${JSON.stringify({ error: `unsupported op '${String(req.op)}'` })}\n`);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(shiftSocketAddress(sockPath), () => resolve());
  });
  return {
    async close() {
      for (const s of connections) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface MockHubRequest {
  method: string;
  url: string;
  auth?: string;
  body?: unknown;
}

async function startMockHostHub(opts: {
  hosts: HubManagedHostSummary[];
  hostsStatus?: number;
  upsertStatus?: number;
  stateStatus?: number;
}): Promise<{
  origin: string;
  requests: MockHubRequest[];
  hosts: HubManagedHostSummary[];
  close(): Promise<void>;
}> {
  const requests: MockHubRequest[] = [];
  const hosts = opts.hosts;
  let nextShiftNum = 100;

  const server = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: unknown;
    if (raw.length > 0) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
    }
    const method = req.method ?? 'GET';
    const url = req.url ?? '/';
    requests.push({
      method,
      url,
      ...(typeof req.headers.authorization === 'string' ? { auth: req.headers.authorization } : {}),
      ...(body !== undefined ? { body } : {}),
    });

    const json = (status: number, payload: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };

    if (method === 'GET' && url === '/api/hosts') {
      if (opts.hostsStatus !== undefined && opts.hostsStatus !== 200) {
        json(opts.hostsStatus, { error: 'not_found', message: 'endpoint not found' });
        return;
      }
      json(200, { ok: true, hosts });
      return;
    }

    const upsertMatch = /^\/api\/hosts\/([^/]+)\/shifts$/.exec(url);
    if (method === 'POST' && upsertMatch !== null) {
      if (opts.upsertStatus !== undefined && opts.upsertStatus !== 200) {
        json(opts.upsertStatus, { error: 'not_found', message: 'endpoint not found' });
        return;
      }
      const agentId = decodeURIComponent(upsertMatch[1]!);
      const host = hosts.find((h) => h.agentId === agentId);
      if (host === undefined) {
        json(404, { error: 'host_not_found', message: 'host not found' });
        return;
      }
      const payload = body as Record<string, unknown>;
      const list = (host.shifts ??= []);
      const existingIdx =
        typeof payload['shiftId'] === 'string'
          ? list.findIndex((s) => s.id === payload['shiftId'])
          : -1;
      let shift: HubManagedHostShiftSummary;
      if (existingIdx !== -1) {
        const prev = list[existingIdx]!;
        shift = {
          ...prev,
          name: String(payload['name']),
          crews: payload['crews'] as string[],
          ...(Array.isArray(payload['scopes']) ? { scopes: payload['scopes'] as string[] } : {}),
          desiredState: 'running',
          revision: prev.revision + 1,
        };
        list[existingIdx] = shift;
      } else {
        shift = {
          id: `mshift_${++nextShiftNum}`,
          name: String(payload['name']),
          crews: payload['crews'] as string[],
          ...(Array.isArray(payload['scopes']) ? { scopes: payload['scopes'] as string[] } : {}),
          desiredState: 'running',
          revision: 1,
        };
        list.push(shift);
      }
      json(200, { ok: true, shift, revision: shift.revision });
      return;
    }

    const stateMatch = /^\/api\/hosts\/([^/]+)\/shifts\/([^/]+)\/state$/.exec(url);
    if (method === 'POST' && stateMatch !== null) {
      if (opts.stateStatus !== undefined && opts.stateStatus !== 200) {
        json(opts.stateStatus, { error: 'not_found', message: 'endpoint not found' });
        return;
      }
      const agentId = decodeURIComponent(stateMatch[1]!);
      const shiftId = decodeURIComponent(stateMatch[2]!);
      const host = hosts.find((h) => h.agentId === agentId);
      const shift = host?.shifts?.find((s) => s.id === shiftId);
      if (shift === undefined) {
        json(404, { error: 'shift_not_found', message: 'shift not found' });
        return;
      }
      const payload = body as Record<string, unknown>;
      shift.desiredState = payload['desiredState'] as 'stopped';
      shift.revision += 1;
      json(200, { ok: true, shift, revision: shift.revision });
      return;
    }

    json(404, { error: 'not_found', message: `unknown ${method} ${url}` });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    hosts,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('host status socket remains strictly read-only and exposes agentId learned from Hub responses', async () => {
  await withTempSocketRoot('s-st-', async (dir) => {
    const fakeHub = {
      postHostEnvelope: async () => ({ ok: true as const, agentId: 'agt_from_envelope' }),
      wake: async () => ({ cursor: 1, changed: true }),
      getDesiredShifts: async () => ({ ok: true as const, agentId: 'agt_host_42', revision: 9, shifts: [] }),
      reportHostState: async () => ({ ok: true as const }),
    } as unknown as HubClient;

    const loop = createHostLoop({
      hub: fakeHub,
      envelope: {
        hostname: 'test-host',
        platform: process.platform,
        cliVersion: '0.5.80',
        policy: {
          remoteControl: true,
          allowedCrews: ['delivery'],
          installedHarnesses: [],
          allowCommandLane: false,
          defPolicy: 'enforce',
          artifactPolicy: 'enforce',
          permissionModeCeiling: 'auto-safe',
          allowedWorkdirRootsConfigured: true,
          defApprovalMode: 'pinned',
          approvedSignerKeyIds: [],
          pinnedDefDigests: [],
          allowHubAutoFetch: false,
        },
      },
      discoverObserved: async () => [],
      reconcile: async () => [],
    });

    await loop.iterate();
    const snap = loop.getStatusSnapshot();
    assert.equal(snap.agentId, 'agt_host_42');
    assert.equal(snap.revision, 9);

    const sockPath = hostSocketPath(dir, 'default');
    const server = await startHostStatusServer({
      account: 'default',
      socketPath: sockPath,
      getStatus: (): HostStatusResponse => ({
        account: 'default',
        origin: 'https://hub.example.test',
        pid: process.pid,
        startedAt: 1700000000000,
        policyPath: join(dir, 'host-policy.json'),
        revision: snap.revision,
        shifts: snap.shifts,
        ...(snap.agentId !== undefined ? { agentId: snap.agentId } : {}),
      }),
    });
    try {
      const status = await requestHostStatus(sockPath);
      assert.equal(status.account, 'default');
      assert.equal(status.origin, 'https://hub.example.test');
      assert.equal(status.pid, process.pid);
      assert.equal(status.startedAt, 1700000000000);
      assert.equal(status.policyPath, join(dir, 'host-policy.json'));
      assert.equal(status.revision, 9);
      assert.deepEqual(status.shifts, []);
      assert.equal(status.agentId, 'agt_host_42');

      // Non-status mutating ops MUST be rejected (strictly read-only socket).
      const reply = await new Promise<string>((resolve, reject) => {
        const sock = createConnection(shiftSocketAddress(sockPath));
        let buf = '';
        sock.once('connect', () => sock.write(`${JSON.stringify({ op: 'start_shift' })}\n`));
        sock.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          if (buf.includes('\n')) {
            sock.destroy();
            resolve(buf.trim());
          }
        });
        sock.once('error', reject);
      });
      const parsedReply = JSON.parse(reply) as { error?: string };
      assert.match(parsedReply.error ?? '', /unsupported op/i);
    } finally {
      await server.close();
    }
  });
});

test('shift list, status, add, and remove surface h/* (managed: true) alongside s/* (managed: false)', async () => {
  await withTempSocketRoot('s-ls-', async (dir) => {
    let managedDaemon: { close(): Promise<void> } | undefined;
    let standaloneDaemon: { close(): Promise<void> } | undefined;
    try {
      const env = makeTestEnv(dir);
      const baseStateDir = resolveStateDir(env, undefined);
      const managedShiftId = 'mshift_managed_01';
      const managedDir = hostShiftDir(baseStateDir, managedShiftId);
      const standaloneDir = managedShiftStateDir(baseStateDir, 'shf_11111111-1111-1111-1111-111111111111');
      const origin = 'http://127.0.0.1:49999';

      managedDaemon = await startFakeShiftSocket({
        stateDir: managedDir,
        name: 'host-primary',
        crews: ['delivery'],
        origin,
        hostManaged: true,
      });
      standaloneDaemon = await startFakeShiftSocket({
        stateDir: standaloneDir,
        name: 'local-adhoc',
        crews: ['qa'],
        origin,
        hostManaged: false,
      });

      // shift list returns both h/* and s/* with managed indicator
      const listOut: string[] = [];
      const listErr: string[] = [];
      const listCode = await runList([], { env, out: (l) => listOut.push(l), err: (l) => listErr.push(l) });
      assert.equal(listCode, 0, listErr.join('\n'));
      const listed = JSON.parse(listOut.join('\n')) as {
        shifts: Array<{ name: string; managed: boolean; serve_crews: string[] }>;
      };
      const byName = new Map(listed.shifts.map((s) => [s.name, s]));
      assert.equal(byName.get('host-primary')?.managed, true);
      assert.equal(byName.get('local-adhoc')?.managed, false);

      // shift status <name> shows managed: true for h/* and managed: false for s/*
      const stManagedOut: string[] = [];
      assert.equal(
        await runStatus(['host-primary'], { env, out: (l) => stManagedOut.push(l), err: () => {} }),
        0,
      );
      assert.equal((JSON.parse(stManagedOut[0]!) as { managed: boolean }).managed, true);

      const stStandaloneOut: string[] = [];
      assert.equal(
        await runStatus(['local-adhoc'], { env, out: (l) => stStandaloneOut.push(l), err: () => {} }),
        0,
      );
      assert.equal((JSON.parse(stStandaloneOut[0]!) as { managed: boolean }).managed, false);

      // shift add / remove targeting a host-managed shift fail cleanly with Dashboard / shift start guidance
      for (const verb of ['add', 'remove'] as const) {
        const editErr: string[] = [];
        const code = await runCrewEdit(verb, ['qa', '--shift', 'host-primary'], {
          env,
          out: () => {},
          err: (l) => editErr.push(l),
        });
        assert.equal(code, 1);
        assert.match(editErr.join('\n'), /Dashboard/);
        assert.match(editErr.join('\n'), /owenloop shift start/);
      }
    } finally {
      await managedDaemon?.close();
      await standaloneDaemon?.close();
    }
  });
});

test('shift start delegates to Hub human REST (create + update reusing shiftId/expectedRevision) and obeys all 7 non-delegation guards', async () => {
  await withTempSocketRoot('s-dl-', async (dir) => {
    let hub: Awaited<ReturnType<typeof startMockHostHub>> | undefined;
    let hostServer: Awaited<ReturnType<typeof startHostStatusServer>> | undefined;
    try {
      hub = await startMockHostHub({
        hosts: [
          {
            agentId: 'agt_host_99',
            agentName: 'default',
            envelope: {
              hostname: 'dev-mac',
              policy: {
                remoteControl: true,
                allowedCrews: ['delivery', 'qa'],
                installedHarnesses: [],
                allowCommandLane: false,
                defPolicy: 'enforce',
                artifactPolicy: 'enforce',
                permissionModeCeiling: 'auto-safe',
                allowedWorkdirRootsConfigured: true,
                defApprovalMode: 'pinned',
                approvedSignerKeyIds: [],
                pinnedDefDigests: [],
                allowHubAutoFetch: false,
              },
            },
            shifts: [],
          },
        ],
      });

      const env = makeTestEnv(dir);
      await storeCredential(
        { env },
        hub.origin,
        { principal: 'human' },
        { kind: 'oauth-pasted', accessToken: 'human-jwt-tok' },
      );
      const baseStateDir = resolveStateDir(env, undefined);
      hostServer = await startHostStatusServer({
        account: 'default',
        socketPath: hostSocketPath(baseStateDir, 'default'),
        getStatus: (): HostStatusResponse => ({
          account: 'default',
          origin: hub!.origin,
          pid: process.pid,
          startedAt: Date.now(),
          policyPath: join(dir, 'host-policy.json'),
          revision: 1,
          shifts: [],
          agentId: 'agt_host_99',
        }),
      });

      let standaloneCalls = 0;
      const fakeStandalone = async (): Promise<number> => {
        standaloneCalls += 1;
        return 0;
      };

      // 1. First shift start creates shift via POST /api/hosts/<agentId>/shifts
      const out1: string[] = [];
      const err1: string[] = [];
      const code1 = await runStart(
        [
          'delivery',
          '--name',
          'primary',
          '--scope',
          'repo-a',
          '--max-agents',
          '3',
          '--cap',
          '6',
          '--origin',
          hub.origin,
        ],
        {
          env,
          out: (l) => out1.push(l),
          err: (l) => err1.push(l),
          hostname: () => 'dev-mac',
          cwd: () => dir,
          runShiftRuntime: fakeStandalone,
        },
      );
      assert.equal(code1, 0, err1.join('\n'));
      assert.equal(standaloneCalls, 0);
      assert.equal(out1[0], `Started shift 'primary' on host 'default' (managed via ${hub.origin})`);
      assert.equal(hub.requests.length, 2);
      assert.equal(hub.requests[0]!.method, 'GET');
      assert.equal(hub.requests[0]!.url, '/api/hosts');
      assert.equal(hub.requests[0]!.auth, 'Bearer human-jwt-tok');
      assert.equal(hub.requests[1]!.method, 'POST');
      assert.equal(hub.requests[1]!.url, '/api/hosts/agt_host_99/shifts');
      assert.deepEqual(hub.requests[1]!.body, {
        name: 'primary',
        crews: ['delivery'],
        scopes: ['repo-a'],
        maxConcurrentAgents: 3,
        dispatchCap: 6,
        desiredState: 'running',
      });

      // 2. Second shift start with same --name reuses shiftId + expectedRevision
      const out2: string[] = [];
      const code2 = await runStart(
        ['delivery', 'qa', '--name', 'primary', '--origin', hub.origin],
        {
          env,
          out: (l) => out2.push(l),
          err: () => {},
          hostname: () => 'dev-mac',
          cwd: () => dir,
          runShiftRuntime: fakeStandalone,
        },
      );
      assert.equal(code2, 0);
      const secondUpsert = hub.requests[3]!.body as Record<string, unknown>;
      assert.equal(secondUpsert['shiftId'], hub.hosts[0]!.shifts![0]!.id);
      assert.equal(secondUpsert['expectedRevision'], 1);
      assert.deepEqual(secondUpsert['crews'], ['delivery', 'qa']);
      assert.equal(secondUpsert['desiredState'], 'running');

      // 3. All 7 recursion & compatibility guards MUST bypass delegation and invoke standalone runtime
      const reqCountBeforeGuards = hub.requests.length;
      const guardCases: Array<{ label: string; argv: string[]; extraEnv?: Record<string, string> }> = [
        { label: '--standalone', argv: ['delivery', '--standalone', '--origin', hub.origin] },
        { label: '--once', argv: ['delivery', '--once', '--origin', hub.origin] },
        { label: '--state-dir', argv: ['delivery', '--state-dir', join(dir, 'pin'), '--origin', hub.origin] },
        { label: '--serve-commands', argv: ['delivery', '--serve-commands', '--origin', hub.origin] },
        {
          label: '--workflow',
          argv: ['delivery', '--workflow', 'wf_0123456789abcdef01234567', '--origin', hub.origin],
        },
        { label: '--work-root', argv: ['delivery', '--work-root', dir, '--origin', hub.origin] },
        {
          label: 'OWENLOOP_HOST_POLICY_SNAPSHOT',
          argv: ['delivery', '--origin', hub.origin],
          extraEnv: { [HOST_POLICY_SNAPSHOT_ENV]: join(dir, 'h-policy', 'abc123.json') },
        },
      ];
      for (const tc of guardCases) {
        const parsed = parseStartArgs(tc.argv);
        assert.equal(
          shouldBypassHostDelegation(parsed, { ...env, ...(tc.extraEnv ?? {}) }),
          true,
          `${tc.label} must bypass delegation`,
        );
        const before: number = standaloneCalls;
        const code = await runStart(tc.argv, {
          env: { ...env, ...(tc.extraEnv ?? {}) },
          out: () => {},
          err: () => {},
          runShiftRuntime: fakeStandalone,
        });
        assert.equal(code, 0, `${tc.label} should fall through to standalone`);
        assert.equal(standaloneCalls, before + 1, `${tc.label} must invoke standalone runtime`);
      }
      assert.equal(hub.requests.length, reqCountBeforeGuards, 'zero Hub requests during guard bypasses');
    } finally {
      await hostServer?.close();
      await hub?.close();
    }
  });
});

test('shift start fails closed with actionable errors on missing human login or Hub 404, and falls back when no host daemon is running', async () => {
  await withTempSocketRoot('s-er-', async (dir) => {
    let hub404: Awaited<ReturnType<typeof startMockHostHub>> | undefined;
    let hostServer: Awaited<ReturnType<typeof startHostStatusServer>> | undefined;
    try {
      hub404 = await startMockHostHub({ hosts: [], hostsStatus: 404 });
      const env = makeTestEnv(dir);
      const baseStateDir = resolveStateDir(env, undefined);

      let standaloneCalls = 0;
      const fakeStandalone = async (): Promise<number> => {
        standaloneCalls += 1;
        return 0;
      };

      // 1. No local host daemon running -> seamless fallback to standalone
      const noHostCode = await runStart(['delivery', '--origin', hub404.origin], {
        env,
        out: () => {},
        err: () => {},
        runShiftRuntime: fakeStandalone,
      });
      assert.equal(noHostCode, 0);
      assert.equal(standaloneCalls, 1);

      // Start local host status server matching hub404.origin
      hostServer = await startHostStatusServer({
        account: 'default',
        socketPath: hostSocketPath(baseStateDir, 'default'),
        getStatus: (): HostStatusResponse => ({
          account: 'default',
          origin: hub404!.origin,
          pid: process.pid,
          startedAt: Date.now(),
          policyPath: join(dir, 'host-policy.json'),
          revision: 0,
          shifts: [],
          agentId: 'agt_1',
        }),
      });

      // 2. Missing human credential -> non-zero, names `owenloop login` and `--standalone`, spawns NO standalone shift
      const missingErr: string[] = [];
      const missingCode = await runStart(['delivery', '--origin', hub404.origin], {
        env,
        out: () => {},
        err: (l) => missingErr.push(l),
        runShiftRuntime: fakeStandalone,
      });
      assert.notEqual(missingCode, 0);
      assert.equal(standaloneCalls, 1, 'must not spawn split-brain standalone shift');
      assert.match(missingErr.join('\n'), /owenloop login/);
      assert.match(missingErr.join('\n'), /--standalone/);

      // 3. Hub returns 404 on /api/hosts -> non-zero, names `--standalone`, spawns NO standalone shift
      await storeCredential(
        { env },
        hub404.origin,
        { principal: 'human' },
        { kind: 'oauth-pasted', accessToken: 'human-tok-404' },
      );
      const err404: string[] = [];
      const code404 = await runStart(['delivery', '--origin', hub404.origin], {
        env,
        out: () => {},
        err: (l) => err404.push(l),
        runShiftRuntime: fakeStandalone,
      });
      assert.equal(code404, 1);
      assert.equal(standaloneCalls, 1, 'must not spawn split-brain standalone shift on 404');
      assert.match(err404.join('\n'), /404/);
      assert.match(err404.join('\n'), /--standalone/);
    } finally {
      await hostServer?.close();
      await hub404?.close();
    }
  });
});

test('shift end delegates host-managed shifts via Hub REST and preserves direct socket end for standalone and --state-dir', async () => {
  await withTempSocketRoot('s-en-', async (dir) => {
    const managedShiftId = 'mshift_end_01';
    let hub: Awaited<ReturnType<typeof startMockHostHub>> | undefined;
    let managedDaemon: { close(): Promise<void> } | undefined;
    let standaloneDaemon: { close(): Promise<void> } | undefined;
    let pinnedDaemon: { close(): Promise<void> } | undefined;
    let hostServer: Awaited<ReturnType<typeof startHostStatusServer>> | undefined;

    try {
      hub = await startMockHostHub({
        hosts: [
          {
            agentId: 'agt_end_77',
            agentName: 'default',
            envelope: { hostname: 'end-host' },
            shifts: [
              {
                id: managedShiftId,
                name: 'managed-one',
                desiredState: 'running',
                crews: ['delivery'],
                revision: 5,
              },
            ],
          },
        ],
      });

      const env = makeTestEnv(dir);
      // Seed settings.json so hubOrigin is also discoverable
      writeFileSync(join(env['OWENLOOP_CONFIG_DIR']!, 'settings.json'), JSON.stringify({ hubOrigin: hub.origin }));

      const baseStateDir = resolveStateDir(env, undefined);
      const managedDir = hostShiftDir(baseStateDir, managedShiftId);
      assert.equal(managedDir.endsWith(deriveHostShiftId6(managedShiftId)), true);
      const standaloneDir = managedShiftStateDir(baseStateDir, 'shf_22222222-2222-2222-2222-222222222222');
      const pinnedDir = join(dir, 'pin');

      let managedSocketEnded = false;
      let standaloneSocketEnded = false;
      let pinnedSocketEnded = false;

      managedDaemon = await startFakeShiftSocket({
        stateDir: managedDir,
        name: 'managed-one',
        crews: ['delivery'],
        origin: hub.origin,
        hostManaged: true,
        onEnd: () => {
          managedSocketEnded = true;
        },
      });
      standaloneDaemon = await startFakeShiftSocket({
        stateDir: standaloneDir,
        name: 'standalone-one',
        crews: ['qa'],
        origin: hub.origin,
        hostManaged: false,
        onEnd: () => {
          standaloneSocketEnded = true;
        },
      });
      pinnedDaemon = await startFakeShiftSocket({
        stateDir: pinnedDir,
        name: 'pinned-one',
        crews: ['ops'],
        origin: hub.origin,
        hostManaged: false,
        onEnd: () => {
          pinnedSocketEnded = true;
        },
      });

      hostServer = await startHostStatusServer({
        account: 'default',
        socketPath: hostSocketPath(baseStateDir, 'default'),
        getStatus: (): HostStatusResponse => ({
          account: 'default',
          origin: hub!.origin,
          pid: process.pid,
          startedAt: Date.now(),
          policyPath: join(dir, 'host-policy.json'),
          revision: 5,
          shifts: [],
          agentId: 'agt_end_77',
        }),
      });

      // 1. Without human credential -> clear login error (never cryptic control-token error)
      const noCredErr: string[] = [];
      const noCredCode = await runEnd(['managed-one'], {
        env,
        out: () => {},
        err: (l) => noCredErr.push(l),
        hostname: () => 'end-host',
      });
      assert.notEqual(noCredCode, 0);
      assert.match(noCredErr.join('\n'), /owenloop login/);
      assert.equal(noCredErr.join('\n').includes('controlToken'), false);
      assert.equal(managedSocketEnded, false);

      // 2. With human credential -> POST /api/hosts/<agentId>/shifts/<shiftId>/state
      await storeCredential(
        { env },
        hub.origin,
        { principal: 'human' },
        { kind: 'oauth-pasted', accessToken: 'human-end-tok' },
      );
      const endOut: string[] = [];
      const endErr: string[] = [];
      const endCode = await runEnd(['managed-one'], {
        env,
        out: (l) => endOut.push(l),
        err: (l) => endErr.push(l),
        hostname: () => 'end-host',
      });
      assert.equal(endCode, 0, endErr.join('\n'));
      const endJson = JSON.parse(endOut[0]!) as Record<string, unknown>;
      assert.equal(endJson['ok'], true);
      assert.equal(endJson['ended'], true);
      assert.equal(endJson['managed'], true);
      assert.equal(endJson['hostAgentId'], 'agt_end_77');
      assert.equal(endJson['shiftId'], managedShiftId);
      assert.equal(endJson['desiredState'], 'stopped');
      assert.equal(managedSocketEnded, false);
      const stateReq = hub.requests.find((r) => r.url === `/api/hosts/agt_end_77/shifts/${managedShiftId}/state`);
      assert.ok(stateReq !== undefined);
      assert.equal(stateReq.method, 'POST');
      assert.equal(stateReq.auth, 'Bearer human-end-tok');
      assert.deepEqual(stateReq.body, { desiredState: 'stopped', expectedRevision: 5 });

      // 3. Standalone shift still uses direct Unix socket `end` op
      const stEndOut: string[] = [];
      const stEndCode = await runEnd(['standalone-one'], {
        env,
        out: (l) => stEndOut.push(l),
        err: () => {},
      });
      assert.equal(stEndCode, 0);
      assert.equal(standaloneSocketEnded, true);
      assert.equal((JSON.parse(stEndOut[0]!) as { ended: boolean }).ended, true);

      // 4. Explicit --state-dir shift still uses direct Unix socket `end` op
      const pinEndOut: string[] = [];
      const pinEndCode = await runEnd(['--state-dir', pinnedDir], {
        env,
        out: (l) => pinEndOut.push(l),
        err: () => {},
      });
      assert.equal(pinEndCode, 0);
      assert.equal(pinnedSocketEnded, true);
      assert.equal((JSON.parse(pinEndOut[0]!) as { ended: boolean }).ended, true);
    } finally {
      await hostServer?.close();
      await managedDaemon?.close();
      await standaloneDaemon?.close();
      await pinnedDaemon?.close();
      await hub?.close();
    }
  });
});
