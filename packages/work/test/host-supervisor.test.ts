import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, test } from 'node:test';

import { packageVersion } from '../../../src/package-version.ts';
import { loadHostPolicy } from '../src/host/policy.ts';
import { createDefaultReconcilerDeps } from '../src/host/reconciler.ts';
import {
  HOST_POLICY_SNAPSHOT_DIR_NAME,
  hostPolicySnapshotPath,
} from '../src/host/snapshot.ts';
import {
  discoverLiveHostSockets,
  hostSocketPath,
  startHostStatusServer,
  type HostStatusResponse,
  type HostStatusServer,
} from '../src/host/server.ts';
import { deriveHostShiftId6 } from '../src/host/validator.ts';
import type { DesiredShift, HostEnvelope, ObservedShiftReport } from '../src/hub/types.ts';
import { requestShift, shiftSocketPath } from '../src/shift/client.ts';
import { isShiftError, type ShiftStatus } from '../src/shift/protocol.ts';
import { hostManagedShiftsRoot, hostShiftDir } from '../src/shift/state.ts';
import { strippedOwenloopEnv } from './helpers/ambient-env.ts';

const BIN = fileURLToPath(new URL('../../../bin/owenloop.mjs', import.meta.url));
const TOKEN = 'tok-host-e2e-secret';
const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);

interface SpawnedCmd {
  child: ChildProcess;
  stdout: () => string;
  stderr: () => string;
  done: Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>;
}

let prevCwd: string;
let root: string;
let home: string;
let stateBase: string;
let workRoot: string;
let children: SpawnedCmd[];

function shortTmpRoot(): string {
  const base = process.env['OWENLOOP_COMMAND_SANDBOX'] === '1' ? tmpdir() : '/tmp';
  return mkdtempSync(join(base, 'ol-h-'));
}

function makeEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...strippedOwenloopEnv(),
    HOME: home,
    OWENLOOP_STATE_DIR: stateBase,
    XDG_STATE_HOME: stateBase,
    XDG_CACHE_HOME: join(root, 'c'),
    OWENLOOP_TOKEN: TOKEN,
    OWENLOOP_HOST_POLL_MS: '60',
    OWENLOOP_HOST_FALLBACK_MS: '5000',
    OWENLOOP_HOST_CHILD_POLL_MS: '100',
    ...extra,
  };
}

function spawnCli(args: string[], extraEnv: Record<string, string> = {}): SpawnedCmd {
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd: root,
    env: makeEnv(extraEnv),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    out += chunk.toString('utf8');
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    err += chunk.toString('utf8');
  });
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>(
    (resolve) => {
      child.once('exit', (code, signal) => {
        resolve({ code, signal, stdout: out, stderr: err });
      });
    },
  );
  const cmd: SpawnedCmd = {
    child,
    stdout: () => out,
    stderr: () => err,
    done,
  };
  children.push(cmd);
  return cmd;
}

async function runCli(
  args: string[],
  extraEnv: Record<string, string> = {},
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return await spawnCli(args, extraEnv).done;
}

async function waitFor<T>(
  predicate: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 15_000,
  label = 'condition',
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val !== undefined) return val;
    await new Promise<void>((r) => setTimeout(r, 40));
  }
  throw new Error(`timed out waiting for ${label} after ${timeoutMs}ms`);
}

function writeValidPolicy(policyPath: string, overrides: Record<string, unknown> = {}): void {
  const doc = {
    remoteControl: true,
    defPolicy: 'enforce',
    artifactPolicy: 'enforce',
    allowCommandLane: false,
    permissionModeCeiling: 'auto-safe',
    allowedWorkdirRoots: [workRoot],
    allowedCrews: ['alpha', 'beta'],
    allowedCapabilities: ['build', 'review'],
    allowedHarnesses: {
      fake: { models: ['m1'], maxEffort: 'high' },
    },
    maxConcurrentAgents: 2,
    dispatchCap: 3,
    pinnedDigests: {
      [DIGEST_A]: { steps: '*' },
    },
    defApprovalMode: 'pinned',
    allowHubAutoFetch: false,
    ...overrides,
  };
  writeFileSync(policyPath, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  chmodSync(policyPath, 0o600);
}

interface MockHostHub {
  origin: string;
  requests: Array<{ method: string; url: string; auth?: string; body?: unknown }>;
  envelopes: HostEnvelope[];
  reports: ObservedShiftReport[][];
  setDesired(shifts: DesiredShift[], revision: number, bumpCursor?: boolean): void;
  close(): Promise<void>;
}

async function startMockHostHub(): Promise<MockHostHub> {
  const requests: Array<{ method: string; url: string; auth?: string; body?: unknown }> = [];
  const envelopes: HostEnvelope[] = [];
  const reports: ObservedShiftReport[][] = [];
  let cursor = 1;
  let desiredRevision = 1;
  let desiredShifts: DesiredShift[] = [];

  const readJson = async (req: IncomingMessage): Promise<unknown> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    if (raw.trim() === '') return undefined;
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  };

  const send = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const server = createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const url = req.url ?? '/';
    const parsedUrl = new URL(url, 'http://127.0.0.1');
    const path = parsedUrl.pathname;
    const body = method === 'POST' ? await readJson(req) : undefined;
    requests.push({ method, url: path, auth: req.headers.authorization, body });

    if (path === '/api/host/envelope' && method === 'POST') {
      envelopes.push(body as HostEnvelope);
      send(res, 200, { ok: true, hostId: 'host_e2e_1' });
      return;
    }
    if (path === '/api/host/desired_shifts' && method === 'GET') {
      send(res, 200, {
        ok: true,
        agentId: 'agent_e2e_1',
        revision: desiredRevision,
        shifts: desiredShifts,
      });
      return;
    }
    if (path === '/api/host/report_state' && method === 'POST') {
      const payload = body as { shifts?: ObservedShiftReport[] } | undefined;
      reports.push(payload?.shifts ?? []);
      send(res, 200, { ok: true });
      return;
    }
    if (path === '/api/wake' && method === 'GET') {
      const sinceParam = parsedUrl.searchParams.get('cursor');
      const since = sinceParam !== null ? Number(sinceParam) : undefined;
      const changed = since === undefined || since !== cursor;
      send(res, 200, { text: 'ok', cursor, changed });
      return;
    }
    if (path === '/api/whoami' && method === 'GET') {
      send(res, 200, {
        text: 'ok',
        orgId: 'org_e2e',
        orgName: 'E2E Org',
        actor: { id: 'agent_e2e_1', kind: 'agent', role: 'agent', scopes: [] },
        tokenStatus: 'active',
        authMethod: 'token',
      });
      return;
    }
    if (path === '/api/rosters' && method === 'GET') {
      send(res, 200, {
        text: 'ok',
        global: {
          build: [{ harness: 'fake', model: 'm1', effort: 'high' }],
        },
        crews: [],
      });
      return;
    }
    if (path === '/api/presence_ping' && method === 'POST') {
      send(res, 200, { text: 'ok', ok: true, name: 'managed', lastSeen: Date.now() });
      return;
    }
    if (path === '/api/whats_next' && method === 'POST') {
      send(res, 200, { text: 'ok', orders: [], instances: [] });
      return;
    }
    send(res, 404, { error: 'not_found', message: `unknown route ${method} ${path}` });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${addr.port}`;

  return {
    origin,
    requests,
    envelopes,
    reports,
    setDesired(shifts, revision, bumpCursor = true) {
      desiredShifts = shifts;
      desiredRevision = revision;
      if (bumpCursor) cursor += 1;
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function stopAllManagedChildShifts(execStateDir: string): Promise<void> {
  const hRoot = hostManagedShiftsRoot(execStateDir);
  if (!existsSync(hRoot)) return;
  for (const entry of readdirSync(hRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const sock = shiftSocketPath(join(hRoot, entry.name));
    if (!existsSync(sock)) continue;
    const tokenPath = join(execStateDir, 'h-control', `${entry.name}.token`);
    let controlToken: string | undefined;
    try {
      const raw = readFileSync(tokenPath, 'utf8').trim();
      if (raw.length > 0) controlToken = raw;
    } catch {
      // Unmanaged or token already removed.
    }
    try {
      const endRes = await requestShift(
        sock,
        { op: 'end', ...(controlToken !== undefined ? { controlToken } : {}) },
        { timeoutMs: 2_000 },
      );
      if (isShiftError(endRes)) {
        // Shift rejected `end` (e.g. missing/mismatched control token); skip waiting for socket close.
        continue;
      }
      // Wait for the managed child shift to close its socket and exit cleanly
      // before `afterEach` removes the temp state directory.
      const closeDeadline = Date.now() + 5_000;
      while (Date.now() < closeDeadline) {
        try {
          await requestShift(sock, { op: 'status' }, { timeoutMs: 250 });
        } catch {
          break;
        }
        await new Promise<void>((r) => setTimeout(r, 25));
      }
    } catch {
      // Already dead.
    }
  }
}

beforeEach(() => {
  prevCwd = process.cwd();
  root = shortTmpRoot();
  process.chdir(root);
  home = join(root, 'h');
  stateBase = join(root, 's');
  workRoot = join(root, 'w');
  mkdirSync(home, { recursive: true });
  mkdirSync(stateBase, { recursive: true });
  mkdirSync(workRoot, { recursive: true });
  children = [];
});

afterEach(async () => {
  for (const cmd of children) {
    if (cmd.child.exitCode === null) {
      cmd.child.kill('SIGTERM');
    }
  }
  await Promise.race([
    Promise.allSettled(children.map((c) => c.done)),
    new Promise<void>((r) => setTimeout(r, 2_000)),
  ]);
  for (const cmd of children) {
    if (cmd.child.exitCode === null) {
      cmd.child.kill('SIGKILL');
    }
  }
  await Promise.allSettled(children.map((c) => c.done));
  await stopAllManagedChildShifts(stateBase);
  process.chdir(prevCwd);
  rmSync(root, { recursive: true, force: true });
});

test('host-e2e: init approve revoke and status run through bin/owenloop.mjs', async () => {
  const policyPath = join(root, 'host-policy.json');

  // 1. init creates a 0600 file and refuses overwriting an existing file.
  const init1 = await runCli(['host', 'init', '--policy', policyPath]);
  assert.equal(init1.code, 0, init1.stderr);
  assert.equal(lstatSync(policyPath).mode & 0o777, 0o600);
  const init2 = await runCli(['host', 'init', '--policy', policyPath]);
  assert.notEqual(init2.code, 0);

  // 2. approve pins digest with sorted deduped steps and merges subsequent calls.
  const app1 = await runCli(['host', 'approve', DIGEST_A, '--steps', 'step-b,step-a', '--policy', policyPath]);
  assert.equal(app1.code, 0, app1.stderr);
  const app2 = await runCli(['host', 'approve', DIGEST_A, '--steps', 'step-c,step-a', '--policy', policyPath]);
  assert.equal(app2.code, 0, app2.stderr);
  const afterApprove = JSON.parse(readFileSync(policyPath, 'utf8')) as {
    pinnedDigests: Record<string, { steps: string[] | '*' }>;
  };
  assert.deepEqual(afterApprove.pinnedDigests[DIGEST_A], { steps: ['step-a', 'step-b', 'step-c'] });

  // 3. revoke removes pinned digest; revoking unknown digest exits nonzero without rewriting.
  const rev1 = await runCli(['host', 'revoke', DIGEST_A, '--policy', policyPath]);
  assert.equal(rev1.code, 0, rev1.stderr);
  const beforeUnknownRevoke = readFileSync(policyPath, 'utf8');
  const revUnknown = await runCli(['host', 'revoke', DIGEST_B, '--policy', policyPath]);
  assert.notEqual(revUnknown.code, 0);
  assert.equal(readFileSync(policyPath, 'utf8'), beforeUnknownRevoke);

  // 4. status exits nonzero when no host supervisor is running.
  const st = await runCli(['host', 'status']);
  assert.notEqual(st.code, 0);
  assert.match(st.stderr, /no host supervisor running/i);
});

test('host-e2e: start fails closed on invalid policy before any hub request', async () => {
  const hub = await startMockHostHub();
  try {
    // 1. Missing policy file -> zero Hub requests.
    const missing = await runCli([
      'host',
      'start',
      '--policy',
      join(root, 'does-not-exist.json'),
      '--origin',
      hub.origin,
    ]);
    assert.notEqual(missing.code, 0);
    assert.equal(hub.requests.length, 0);

    // 2. Relative --policy path -> fails closed naming the path, zero Hub requests.
    const rel = await runCli(['host', 'start', '--policy', 'relative-policy.json', '--origin', hub.origin]);
    assert.notEqual(rel.code, 0);
    assert.match(rel.stderr, /relative-policy\.json/);
    assert.equal(hub.requests.length, 0);

    // 3. remoteControl: false policy -> fails closed, zero Hub requests.
    const badPath = join(root, 'bad-policy.json');
    writeValidPolicy(badPath, { remoteControl: false });
    const bad = await runCli(['host', 'start', '--policy', badPath, '--origin', hub.origin]);
    assert.notEqual(bad.code, 0);
    assert.match(bad.stderr, /remoteControl/i);
    assert.equal(hub.requests.length, 0);
  } finally {
    await hub.close();
  }
});

test('host-e2e: out-of-ceiling directive is reported policy_denied and spawns no child shift', async () => {
  const hub = await startMockHostHub();
  const policyPath = join(root, 'policy.json');
  writeValidPolicy(policyPath);
  hub.setDesired(
    [
      {
        id: 'shift-denied-1',
        name: 'DeniedShift',
        desiredState: 'running',
        crews: ['unauthorized-crew'],
        rosterOverrides: {
          build: [{ harness: 'other-harness', model: 'x', effort: 'max' }],
        },
        revision: 1,
      },
    ],
    1,
    false,
  );

  try {
    const sup = spawnCli(['host', 'start', '--policy', policyPath, '--origin', hub.origin]);

    const firstReport = await waitFor(
      () => (hub.reports.length > 0 ? hub.reports[hub.reports.length - 1] : undefined),
      15_000,
      'policy_denied report_state',
    );
    assert.equal(hub.envelopes.length >= 1, true);
    assert.equal(hub.envelopes[0]!.cliVersion, packageVersion());
    assert.notEqual(hub.envelopes[0]!.cliVersion, '0.0.0');
    assert.equal(hub.envelopes[0]!.policy.allowedWorkdirRootsConfigured, true);
    // Ensure workdir paths are NOT leaked in envelope.
    assert.equal(JSON.stringify(hub.envelopes[0]!).includes(workRoot), false);

    assert.equal(firstReport.length, 1);
    assert.equal(firstReport[0]!.id, 'shift-denied-1');
    assert.equal(firstReport[0]!.observedState, 'policy_denied');
    assert.match(firstReport[0]!.reason ?? '', /\bcrew:/);
    assert.match(firstReport[0]!.reason ?? '', /\bharness:/);

    // Confirm NO child shift was spawned under h/.
    const hRoot = hostManagedShiftsRoot(stateBase);
    const spawnedDirs = existsSync(hRoot) ? readdirSync(hRoot) : [];
    assert.equal(spawnedDirs.length, 0, 'no child shift may be spawned for a denied directive');

    // Verify `owenloop host status` returns the live status over the Unix socket.
    const statusRes = await runCli(['host', 'status']);
    assert.equal(statusRes.code, 0, statusRes.stderr);
    const parsedStatus = JSON.parse(statusRes.stdout) as HostStatusResponse;
    assert.equal(parsedStatus.revision, 1);
    assert.equal(parsedStatus.shifts.length, 1);
    assert.equal(parsedStatus.shifts[0]!.observedState, 'policy_denied');

    sup.child.kill('SIGTERM');
    const exit = await sup.done;
    assert.equal(exit.code, 0, sup.stderr());
  } finally {
    await hub.close();
  }
});

test('host-e2e: managed child shift starts reconfigures drains and stops over real sockets', async () => {
  const hub = await startMockHostHub();
  const policyPath = join(root, 'policy.json');
  writeValidPolicy(policyPath);
  const shiftId = 'shift-live-1';
  const shiftDir = hostShiftDir(stateBase, shiftId);
  const childSock = shiftSocketPath(shiftDir);

  hub.setDesired(
    [
      {
        id: shiftId,
        name: 'ManagedAlpha',
        desiredState: 'running',
        crews: ['alpha'],
        rosterOverrides: { build: [{ harness: 'fake', model: 'm1', effort: 'high' }] },
        maxConcurrentAgents: 1,
        dispatchCap: 2,
        revision: 1,
      },
    ],
    1,
    false,
  );

  try {
    const sup = spawnCli(['host', 'start', '--policy', policyPath, '--origin', hub.origin]);

    // Phase 1: child shift starts under h/<id6>/ with sealed 0600 snapshot under h-policy/<id6>.json.
    await waitFor(
      () => {
        const latest = hub.reports[hub.reports.length - 1];
        if (!latest || latest.length !== 1) return undefined;
        return latest[0]!.observedState === 'running' && latest[0]!.appliedRevision === 1
          ? latest[0]
          : undefined;
      },
      15_000,
      'child shift running at revision 1',
    );

    const snapPath = hostPolicySnapshotPath(stateBase, shiftId);
    assert.ok(snapPath.includes(HOST_POLICY_SNAPSHOT_DIR_NAME));
    assert.equal(lstatSync(snapPath).mode & 0o777, 0o600);
    assert.equal(deriveHostShiftId6(shiftId).length, 6);

    const st1 = (await requestShift(childSock, { op: 'status' }, { timeoutMs: 2_000 })) as ShiftStatus;
    assert.deepEqual(st1.serve_crews, ['alpha']);
    assert.equal(st1.applied_revision, 1);
    assert.equal(st1.cap, 2);
    assert.equal(Object.prototype.hasOwnProperty.call(st1, 'draining'), false);
    const initialShiftId = st1.shift_id;

    // Phase 2: reconfigure (revision 2) updates crews and cap live on the SAME child shift PID.
    hub.setDesired(
      [
        {
          id: shiftId,
          name: 'ManagedAlpha',
          desiredState: 'running',
          crews: ['alpha', 'beta'],
          rosterOverrides: { build: [{ harness: 'fake', model: 'm1', effort: 'medium' }] },
          maxConcurrentAgents: 2,
          dispatchCap: 3,
          revision: 2,
        },
      ],
      2,
      true,
    );
    await waitFor(
      () => {
        const latest = hub.reports[hub.reports.length - 1];
        if (!latest || latest.length !== 1) return undefined;
        return latest[0]!.observedState === 'running' && latest[0]!.appliedRevision === 2
          ? latest[0]
          : undefined;
      },
      15_000,
      'child shift reconfigured to revision 2',
    );
    const st2 = (await requestShift(childSock, { op: 'status' }, { timeoutMs: 2_000 })) as ShiftStatus;
    assert.equal(st2.shift_id, initialShiftId, 'reconfigure must update the running child shift in place');
    assert.deepEqual(st2.serve_crews, ['alpha', 'beta']);
    assert.equal(st2.applied_revision, 2);
    assert.equal(st2.cap, 3);

    // Phase 3: drain (revision 3) flips draining: true on the child shift.
    hub.setDesired(
      [
        {
          id: shiftId,
          name: 'ManagedAlpha',
          desiredState: 'draining',
          crews: ['alpha', 'beta'],
          revision: 3,
        },
      ],
      3,
      true,
    );
    await waitFor(
      () => {
        const latest = hub.reports[hub.reports.length - 1];
        if (!latest || latest.length !== 1) return undefined;
        return latest[0]!.observedState === 'draining' && latest[0]!.appliedRevision === 3
          ? latest[0]
          : undefined;
      },
      15_000,
      'child shift draining at revision 3',
    );
    const st3 = (await requestShift(childSock, { op: 'status' }, { timeoutMs: 2_000 })) as ShiftStatus;
    assert.equal(st3.draining, true);
    assert.equal(st3.applied_revision, 3);

    // Phase 4: stopped (revision 4) sends `end` and shuts down the child shift cleanly.
    hub.setDesired(
      [
        {
          id: shiftId,
          name: 'ManagedAlpha',
          desiredState: 'stopped',
          crews: ['alpha', 'beta'],
          revision: 4,
        },
      ],
      4,
      true,
    );
    await waitFor(
      () => {
        const latest = hub.reports[hub.reports.length - 1];
        if (!latest || latest.length !== 1) return undefined;
        return latest[0]!.observedState === 'stopped' ? latest[0] : undefined;
      },
      15_000,
      'child shift stopped',
    );
    await waitFor(
      async () => {
        try {
          await requestShift(childSock, { op: 'status' }, { timeoutMs: 500 });
          return undefined;
        } catch {
          return true;
        }
      },
      5_000,
      'child shift socket closed',
    );

    sup.child.kill('SIGTERM');
    const exit = await sup.done;
    assert.equal(exit.code, 0, sup.stderr());
  } finally {
    await hub.close();
  }
});

test('host-e2e: second host start for the same account is refused', async () => {
  const hub = await startMockHostHub();
  const policyPath = join(root, 'policy.json');
  writeValidPolicy(policyPath);
  const account = 'acct-singleton';

  try {
    const first = spawnCli(['host', 'start', '--policy', policyPath, '--as', account, '--origin', hub.origin]);

    // Wait until the first supervisor is bound and answering `host status`.
    await waitFor(
      async () => {
        const st = await runCli(['host', 'status', '--as', account]);
        return st.code === 0 ? (JSON.parse(st.stdout) as HostStatusResponse) : undefined;
      },
      15_000,
      'first supervisor listening',
    );

    // Second `host start` for the same account must exit nonzero without disturbing the first.
    const second = await runCli(['host', 'start', '--policy', policyPath, '--as', account, '--origin', hub.origin]);
    assert.notEqual(second.code, 0);
    assert.match(second.stderr, /already running/i);

    // First supervisor is still alive and healthy.
    const statusAfter = await runCli(['host', 'status', '--as', account]);
    assert.equal(statusAfter.code, 0, statusAfter.stderr);
    const parsed = JSON.parse(statusAfter.stdout) as HostStatusResponse;
    assert.equal(parsed.account, account);

    first.child.kill('SIGTERM');
    const exit = await first.done;
    assert.equal(exit.code, 0, first.stderr());
  } finally {
    await hub.close();
  }
});

test('host-e2e: supervisor restart applies revoked digest and tightened policy at unchanged hub revision', async () => {
  const hub = await startMockHostHub();
  const policyPath = join(root, 'policy.json');
  const subWorkRoot = join(workRoot, 'sub');
  mkdirSync(subWorkRoot, { recursive: true });
  writeValidPolicy(policyPath, {
    pinnedDigests: {
      [DIGEST_A]: { steps: '*' },
      [DIGEST_B]: { steps: '*' },
    },
  });
  const shiftId = 'shift-policy-drift-1';
  const shiftDir = hostShiftDir(stateBase, shiftId);
  const childSock = shiftSocketPath(shiftDir);
  const snapPath = hostPolicySnapshotPath(stateBase, shiftId);

  hub.setDesired(
    [
      {
        id: shiftId,
        name: 'DriftAlpha',
        desiredState: 'running',
        crews: ['alpha'],
        revision: 1,
      },
    ],
    1,
    false,
  );

  try {
    // 1. Start supervisor and wait for managed child shift at revision 1.
    const sup1 = spawnCli(['host', 'start', '--policy', policyPath, '--origin', hub.origin]);
    await waitFor(
      () => {
        const latest = hub.reports[hub.reports.length - 1];
        if (!latest || latest.length !== 1) return undefined;
        return latest[0]!.observedState === 'running' && latest[0]!.appliedRevision === 1
          ? latest[0]
          : undefined;
      },
      15_000,
      'initial shift running at revision 1',
    );
    const stInitial = (await requestShift(childSock, { op: 'status' }, { timeoutMs: 2_000 })) as ShiftStatus;
    const snapBefore = JSON.parse(readFileSync(snapPath, 'utf8')) as {
      policy: { pinnedDigests: Record<string, unknown>; permissionModeCeiling: string; allowedWorkdirRoots: string[] };
    };
    assert.ok(DIGEST_B in snapBefore.policy.pinnedDigests);
    assert.equal(snapBefore.policy.permissionModeCeiling, 'auto-safe');

    // 2. Stop supervisor via SIGTERM (child shift intentionally keeps running).
    sup1.child.kill('SIGTERM');
    assert.equal((await sup1.done).code, 0, sup1.stderr());

    // 3. Offline operator revokes DIGEST_B and tightens permissionModeCeiling to 'ask' (Hub revision stays 1!).
    const revRes = await runCli(['host', 'revoke', DIGEST_B, '--policy', policyPath]);
    assert.equal(revRes.code, 0, revRes.stderr);
    const rawPolicy = JSON.parse(readFileSync(policyPath, 'utf8')) as Record<string, unknown>;
    rawPolicy['permissionModeCeiling'] = 'ask';
    writeFileSync(policyPath, `${JSON.stringify(rawPolicy, null, 2)}\n`, { mode: 0o600 });
    chmodSync(policyPath, 0o600);

    // 4. Restart supervisor — Hub STILL serves revision 1, yet snapshot must be updated in place via reconfigure.
    const sup2 = spawnCli(['host', 'start', '--policy', policyPath, '--origin', hub.origin]);
    await waitFor(
      () => {
        const snap = JSON.parse(readFileSync(snapPath, 'utf8')) as {
          policy: { pinnedDigests: Record<string, unknown>; permissionModeCeiling: string };
        };
        return !(DIGEST_B in snap.policy.pinnedDigests) && snap.policy.permissionModeCeiling === 'ask'
          ? snap
          : undefined;
      },
      15_000,
      'revoked digest and ask ceiling reflected in sealed snapshot at unchanged revision',
    );
    const stAfterReconf = (await requestShift(childSock, { op: 'status' }, { timeoutMs: 2_000 })) as ShiftStatus;
    assert.equal(stAfterReconf.shift_id, stInitial.shift_id, 'non-boot drift reconfigures child shift in place');

    // 5. Stop supervisor, narrow allowedWorkdirRoots (a shift boot-time invariant), and restart at SAME revision 1.
    sup2.child.kill('SIGTERM');
    assert.equal((await sup2.done).code, 0, sup2.stderr());
    rawPolicy['allowedWorkdirRoots'] = [subWorkRoot];
    writeFileSync(policyPath, `${JSON.stringify(rawPolicy, null, 2)}\n`, { mode: 0o600 });
    chmodSync(policyPath, 0o600);

    const sup3 = spawnCli(['host', 'start', '--policy', policyPath, '--origin', hub.origin]);
    const stAfterRootsRespawn = await waitFor(
      async () => {
        try {
          const st = (await requestShift(childSock, { op: 'status' }, { timeoutMs: 1_000 })) as ShiftStatus;
          return st.shift_id !== stInitial.shift_id ? st : undefined;
        } catch {
          return undefined;
        }
      },
      15_000,
      'child shift respawned after allowedWorkdirRoots boot-invariant drift',
    );
    const snapAfterRespawn = JSON.parse(readFileSync(snapPath, 'utf8')) as {
      policy: { allowedWorkdirRoots: string[]; allowCommandLane: boolean };
    };
    assert.deepEqual(snapAfterRespawn.policy.allowedWorkdirRoots, [subWorkRoot]);
    assert.equal(snapAfterRespawn.policy.allowCommandLane, false);

    sup3.child.kill('SIGTERM');
    assert.equal((await sup3.done).code, 0, sup3.stderr());

    // 6. Toggle allowCommandLane: true locally with equal 4/4 caps (default execReserve=1 -> agent_ceiling=3)
    //    and restart supervisor at SAME revision 1 -> publishes allowCommandLane: true in Hub envelope,
    //    updates sealed snapshot, respawns child shift reporting max_concurrent_agents=4 & exec_reserve=1,
    //    and converges idempotently across multiple fallback reconcile ticks without reconfigure churn.
    const envelopesBeforeCmdToggle = hub.envelopes.length;
    rawPolicy['allowCommandLane'] = true;
    rawPolicy['maxConcurrentAgents'] = 4;
    rawPolicy['dispatchCap'] = 4;
    writeFileSync(policyPath, `${JSON.stringify(rawPolicy, null, 2)}\n`, { mode: 0o600 });
    chmodSync(policyPath, 0o600);

    const sup4 = spawnCli(['host', 'start', '--policy', policyPath, '--origin', hub.origin], {
      OWENLOOP_HOST_FALLBACK_MS: '120',
    });
    const stAfterCmdToggle = await waitFor(
      async () => {
        try {
          const st = (await requestShift(childSock, { op: 'status' }, { timeoutMs: 1_000 })) as ShiftStatus;
          return st.shift_id !== stAfterRootsRespawn.shift_id && st.cycles_completed >= 1 ? st : undefined;
        } catch {
          return undefined;
        }
      },
      15_000,
      'child shift respawned after allowCommandLane boot-invariant toggle',
    );
    assert.ok(hub.envelopes.length > envelopesBeforeCmdToggle, 'expected Hub envelope repost after restart');
    assert.equal(hub.envelopes.at(-1)?.policy.allowCommandLane, true);
    const snapAfterCmdToggle = JSON.parse(readFileSync(snapPath, 'utf8')) as {
      policy: { allowCommandLane: boolean };
    };
    assert.equal(snapAfterCmdToggle.policy.allowCommandLane, true);
    assert.equal(stAfterCmdToggle.cap, 4);
    assert.equal(stAfterCmdToggle.agent_ceiling, 3);
    assert.equal(stAfterCmdToggle.max_concurrent_agents, 4);
    assert.equal(stAfterCmdToggle.exec_reserve, 1);

    // Wait for >= 3 fallback reconcile cycles after convergence and verify the snapshot file
    // is never rewritten (same inode) and child shift presence_ping does not churn from spurious reconfigure.
    const snapInoBefore = lstatSync(snapPath).ino;
    const reportsBefore = hub.reports.length;
    const presenceBefore = hub.requests.filter((r) => r.url === '/api/presence_ping').length;
    await waitFor(
      () => (hub.reports.length >= reportsBefore + 3 ? hub.reports.length : undefined),
      5_000,
      'three fallback reconcile cycles after allowCommandLane convergence',
    );
    assert.equal(lstatSync(snapPath).ino, snapInoBefore, 'converged shift must not rewrite snapshot on fallback ticks');
    const presenceAfter = hub.requests.filter((r) => r.url === '/api/presence_ping').length;
    assert.equal(
      presenceAfter,
      presenceBefore,
      'converged shift must not receive spurious reconfigure wakeups resetting presence_ping',
    );
    const stAfterConvergence = (await requestShift(childSock, { op: 'status' }, { timeoutMs: 1_000 })) as ShiftStatus;
    assert.equal(stAfterConvergence.shift_id, stAfterCmdToggle.shift_id);

    sup4.child.kill('SIGTERM');
    assert.equal((await sup4.done).code, 0, sup4.stderr());

    // Stop the surviving managed child shift explicitly and confirm its socket closes.
    await stopAllManagedChildShifts(stateBase);
    await waitFor(
      async () => {
        try {
          await requestShift(childSock, { op: 'status' }, { timeoutMs: 300 });
          return undefined;
        } catch {
          return true;
        }
      },
      5_000,
      'DriftAlpha child shift shut down cleanly',
    );
  } finally {
    await stopAllManagedChildShifts(stateBase);
    await hub.close();
  }
});

test('owenloop host status auto-discovers unique live non-default host, ignores stale sockets, lists multi-host ambiguity, and never falls back on explicit --as', async () => {
  const servers: HostStatusServer[] = [];
  try {
    const policyPath = join(root, 'host-policy.json');
    writeValidPolicy(policyPath);
    const origin = 'https://hub.example.test';

    // Seed non-socket and unrelated files in baseStateDir plus a real stale AF_UNIX socket
    // left behind by a SIGKILLed process to confirm discovery is non-destructive.
    const staleRegularPath = join(stateBase, 'host-deadbe.sock');
    const unrelatedPath = join(stateBase, 'host-nothex.sock');
    const staleUnixPath = hostSocketPath(stateBase, 'stale-kill');
    writeFileSync(staleRegularPath, 'stale', 'utf8');
    writeFileSync(unrelatedPath, 'other', 'utf8');
    await new Promise<void>((resolveDone, rejectDone) => {
      const killer = spawn(
        process.execPath,
        [
          '-e',
          `const net = require('node:net'); const s = net.createServer(); s.listen(${JSON.stringify(basename(staleUnixPath))}, () => process.kill(process.pid, 'SIGKILL'));`,
        ],
        { cwd: stateBase, stdio: 'ignore' },
      );
      killer.once('error', rejectDone);
      killer.once('exit', () => resolveDone());
    });
    assert.equal(lstatSync(staleUnixPath).isSocket(), true, 'fixture must create a real stale Unix socket');

    const srvA = await startHostStatusServer({
      account: 'work-mac',
      socketPath: hostSocketPath(stateBase, 'work-mac'),
      getStatus: () => ({
        account: 'work-mac',
        origin,
        pid: process.pid,
        startedAt: Date.now(),
        policyPath,
        revision: 1,
        shifts: [],
      }),
    });
    servers.push(srvA);

    // Direct helper check: returns only the live host and leaves stale entries untouched.
    const liveOne = await discoverLiveHostSockets(stateBase);
    assert.deepEqual(liveOne.map((d) => d.status.account), ['work-mac']);
    assert.equal(existsSync(staleRegularPath), true, 'auto-discovery must be non-destructive');
    assert.equal(existsSync(staleUnixPath), true, 'auto-discovery must not unlink stale Unix sockets');

    // 1. Omitting --as when default socket is absent auto-discovers the single live host (exit 0 JSON).
    const autoRes = await runCli(['host', 'status']);
    assert.equal(autoRes.code, 0, autoRes.stderr);
    const autoStatus = JSON.parse(autoRes.stdout) as HostStatusResponse;
    assert.equal(autoStatus.account, 'work-mac');
    assert.equal(autoStatus.origin, origin);

    // 2. Explicit --as for a missing account NEVER falls back to work-mac.
    const explicitMiss = await runCli(['host', 'status', '--as', 'missing-acct']);
    assert.equal(explicitMiss.code, 1);
    assert.match(explicitMiss.stderr, /no host supervisor running/i);
    assert.equal(explicitMiss.stdout.trim(), '');

    // 3. Starting a second live host (`acct-b`) makes omitted --as ambiguous: exit 1 listing both accounts.
    const srvB = await startHostStatusServer({
      account: 'acct-b',
      socketPath: hostSocketPath(stateBase, 'acct-b'),
      getStatus: () => ({
        account: 'acct-b',
        origin,
        pid: process.pid,
        startedAt: Date.now(),
        policyPath,
        revision: 1,
        shifts: [],
      }),
    });
    servers.push(srvB);

    const liveTwo = await discoverLiveHostSockets(stateBase);
    assert.deepEqual(liveTwo.map((d) => d.status.account), ['acct-b', 'work-mac']);

    const multiRes = await runCli(['host', 'status']);
    assert.equal(multiRes.code, 1);
    assert.equal(multiRes.stdout.trim(), '');
    assert.match(multiRes.stderr, /multiple host supervisors/i);
    assert.match(multiRes.stderr, /--as acct-b/);
    assert.match(multiRes.stderr, /--as work-mac/);
  } finally {
    for (const srv of servers) await srv.close();
  }
});

test('host-e2e: live spawnShift collision preserves control token and pre-corrupted token self-heals via SIGTERM + respawn', async () => {
  const hub = await startMockHostHub();
  const policyPath = join(root, 'policy.json');
  const subWorkRoot = join(workRoot, 'sub');
  mkdirSync(subWorkRoot, { recursive: true });
  writeValidPolicy(policyPath);
  const shiftId = 'shift-lockout-heal-1';
  const id6 = deriveHostShiftId6(shiftId);
  const shiftDir = hostShiftDir(stateBase, shiftId);
  const childSock = shiftSocketPath(shiftDir);
  const snapPath = hostPolicySnapshotPath(stateBase, shiftId);
  const tokenPath = join(stateBase, 'h-control', `${id6}.token`);
  const pendingTokenPath = join(stateBase, 'h-control', `${id6}.token.pending`);

  const desiredRunningRev1: DesiredShift = {
    id: shiftId,
    name: 'HealAlpha',
    desiredState: 'running',
    crews: ['alpha'],
    revision: 1,
  };
  hub.setDesired([desiredRunningRev1], 1, false);

  try {
    // 1. Start supervisor and wait for managed child shift running at revision 1.
    const sup1 = spawnCli(['host', 'start', '--policy', policyPath, '--origin', hub.origin]);
    await waitFor(
      () => {
        const latest = hub.reports[hub.reports.length - 1];
        if (!latest || latest.length !== 1) return undefined;
        return latest[0]!.observedState === 'running' && latest[0]!.appliedRevision === 1
          ? latest[0]
          : undefined;
      },
      15_000,
      'initial shift running at revision 1',
    );

    const st1 = (await requestShift(childSock, { op: 'status' }, { timeoutMs: 2_000 })) as ShiftStatus;
    assert.equal(typeof st1.pid, 'number');
    assert.ok(st1.pid! > 1);
    assert.equal(existsSync(tokenPath), true);
    assert.equal(lstatSync(tokenPath).mode & 0o777, 0o600);
    assert.equal(existsSync(pendingTokenPath), false);
    const originalTokenBytes = readFileSync(tokenPath, 'utf8');

    // 2. Live spawnShift collision over the already-running real child shift:
    //    duplicate child fails cleanly, existing .token is byte-for-byte untouched,
    //    and .token.pending is removed.
    const loadedPolicy = loadHostPolicy(policyPath);
    const collisionDeps = createDefaultReconcilerDeps({
      policy: loadedPolicy,
      baseStateDir: stateBase,
      origin: hub.origin,
      account: 'default',
      env: makeEnv(),
      owenloopBin: BIN,
      spawnTimeoutMs: 3_000,
    });
    await assert.rejects(
      () =>
        collisionDeps.spawnShift({
          shift: desiredRunningRev1,
          stateDir: shiftDir,
          socketPath: childSock,
          snapshotPath: snapPath,
        }),
      /exited before socket ready|timed out waiting for child shift/,
    );
    assert.equal(readFileSync(tokenPath, 'utf8'), originalTokenBytes, 'live shift .token must remain untouched');
    assert.equal(existsSync(pendingTokenPath), false, '.token.pending must be cleaned up after failed spawn');

    // 3. Stop supervisor 1 (child shift stays live), corrupt h-control/<id6>.token on disk
    //    (simulating 0.5.91 token lockout), and change a boot-invariant policy field so the
    //    restarted supervisor must end and respawn the locked-out child shift.
    sup1.child.kill('SIGTERM');
    assert.equal((await sup1.done).code, 0, sup1.stderr());

    const corruptToken = '0'.repeat(64);
    writeFileSync(tokenPath, `${corruptToken}\n`, { mode: 0o600 });
    chmodSync(tokenPath, 0o600);

    // Confirm socket authentication is still strictly enforced against the corrupted token.
    const rejectedEnd = await requestShift(
      childSock,
      { op: 'end', controlToken: corruptToken },
      { timeoutMs: 2_000 },
    );
    assert.equal(isShiftError(rejectedEnd), true);
    if (isShiftError(rejectedEnd)) {
      assert.match(rejectedEnd.error, /invalid supervisor control token/i);
    }

    const rawPolicy = JSON.parse(readFileSync(policyPath, 'utf8')) as Record<string, unknown>;
    rawPolicy['allowedWorkdirRoots'] = [subWorkRoot];
    writeFileSync(policyPath, `${JSON.stringify(rawPolicy, null, 2)}\n`, { mode: 0o600 });
    chmodSync(policyPath, 0o600);

    // 4. Restart supervisor — endShift self-heals via verified-PID SIGTERM and respawns cleanly.
    const reportsBeforeHeal = hub.reports.length;
    const sup2 = spawnCli(['host', 'start', '--policy', policyPath, '--origin', hub.origin]);
    const stHealed = await waitFor(
      async () => {
        try {
          const st = (await requestShift(childSock, { op: 'status' }, { timeoutMs: 1_000 })) as ShiftStatus;
          return st.shift_id !== st1.shift_id && st.pid !== st1.pid ? st : undefined;
        } catch {
          return undefined;
        }
      },
      15_000,
      'child shift self-healed via SIGTERM and respawned',
    );
    assert.equal(typeof stHealed.pid, 'number');
    assert.notEqual(stHealed.pid, st1.pid);

    await waitFor(
      () => {
        const recent = hub.reports.slice(reportsBeforeHeal);
        const latest = recent[recent.length - 1];
        if (!latest || latest.length !== 1) return undefined;
        return latest[0]!.observedState === 'running' && latest[0]!.shiftId === stHealed.shift_id
          ? latest[0]
          : undefined;
      },
      15_000,
      'supervisor reported running for respawned child shift',
    );

    // Confirm no stop-rejected lockout occurred and the new 0600 control token works for live reconfigure.
    const healReports = hub.reports.slice(reportsBeforeHeal).flat();
    assert.equal(
      healReports.some((r) => r.error?.includes('shift stop rejected')),
      false,
      'supervisor must self-heal instead of looping in shift stop rejected',
    );
    assert.equal(existsSync(tokenPath), true);
    assert.equal(lstatSync(tokenPath).mode & 0o777, 0o600);
    assert.equal(existsSync(pendingTokenPath), false);
    const healedToken = readFileSync(tokenPath, 'utf8').trim();
    assert.notEqual(healedToken, corruptToken);
    assert.notEqual(healedToken, originalTokenBytes.trim());

    hub.setDesired(
      [
        {
          id: shiftId,
          name: 'HealAlpha',
          desiredState: 'running',
          crews: ['alpha', 'beta'],
          revision: 2,
        },
      ],
      2,
      true,
    );
    await waitFor(
      () => {
        const latest = hub.reports[hub.reports.length - 1];
        if (!latest || latest.length !== 1) return undefined;
        return latest[0]!.observedState === 'running' && latest[0]!.appliedRevision === 2
          ? latest[0]
          : undefined;
      },
      15_000,
      'respawned shift reconfigured to revision 2 with fresh control token',
    );

    sup2.child.kill('SIGTERM');
    assert.equal((await sup2.done).code, 0, sup2.stderr());
  } finally {
    await stopAllManagedChildShifts(stateBase);
    await hub.close();
  }
});
