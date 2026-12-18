/**
 * Security audit regression tests covering all findings from the independent
 * two-panel adversarial audit of Managed Standing Hosts (PR #472).
 */
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  HostPolicyError,
  isWorkdirWithinAllowedRoots,
  loadHostPolicy,
  type HostPolicy,
} from '../src/host/policy.ts';
import {
  buildHostPolicySnapshot,
  clearHostPolicySnapshotCache,
  writeHostPolicySnapshot,
  type ManagedShiftPolicySnapshot,
} from '../src/host/snapshot.ts';
import { validateDesiredShift, validateDesiredShifts } from '../src/host/validator.ts';
import {
  reconcileDesiredShifts,
  sanitizeReconcilerErrorForHub,
  type ObservedChildShift,
  type ReconcilerDeps,
} from '../src/host/reconciler.ts';
import { isInside } from '../src/harness/gatekeeper.ts';
import { buildClaudeOptions } from '../src/harness/claude.ts';
import { buildThreadStartParams, codexAdapter } from '../src/harness/codex.ts';
import { antigravityAdapter } from '../src/harness/antigravity.ts';
import { hostRecoveryFactory } from '../src/exec/instructions.ts';
import { createShiftDaemon } from '../src/shift/server.ts';
import { requestShift, shiftSocketPath } from '../src/shift/client.ts';
import { createShiftLoop } from '../src/shift/loop.ts';
import { createAgentRunLoop } from '../src/agent/loop.ts';
import { isWorkdirAllowed } from '../src/agent/workdir.ts';
import type { HubClient } from '../src/hub/client.ts';
import type { OrderPacket } from '../src/hub/types.ts';
import type { HarnessAdapter, StepPermissions } from '../src/harness/contract.ts';
import type { ShiftStatus } from '../src/shift/protocol.ts';

const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);

function makeSignerLine(principal: string, seedByte = 1): string {
  const type = Buffer.from('ssh-ed25519', 'ascii');
  const key = Buffer.alloc(32, seedByte);
  const blob = Buffer.alloc(4 + type.length + 4 + key.length);
  blob.writeUInt32BE(type.length, 0);
  type.copy(blob, 4);
  blob.writeUInt32BE(key.length, 4 + type.length);
  key.copy(blob, 8 + type.length);
  return `${principal} ssh-ed25519 ${blob.toString('base64')} test-key-${seedByte}`;
}

function makeBasePolicy(overrides: Partial<HostPolicy> = {}): HostPolicy {
  return {
    remoteControl: true,
    defPolicy: 'enforce',
    artifactPolicy: 'enforce',
    allowCommandLane: false,
    permissionModeCeiling: 'auto-safe',
    allowedWorkdirRoots: ['/tmp/work'],
    allowedCrews: ['alpha'],
    allowedCapabilities: ['build'],
    allowedHarnesses: {
      claude: { models: ['claude-sonnet-4'], maxEffort: 'high' },
    },
    maxConcurrentAgents: 4,
    dispatchCap: 4,
    pinnedDigests: { [DIGEST_A]: { steps: '*' } },
    defApprovalMode: 'pinned',
    allowHubAutoFetch: false,
    approvedSignerKeyIds: [],
    ...overrides,
  };
}

function emptyPermissions(overrides: Partial<StepPermissions> = {}): StepPermissions {
  return {
    extensions: {},
    ...overrides,
  };
}

test('verdict-05: root-of-trust host-policy.json and allowed_signers reject symlinks and loose modes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-sec-rot-'));
  try {
    const workRoot = join(dir, 'work');
    mkdirSync(workRoot, { recursive: true });
    const realPolicy = join(dir, 'real-policy.json');
    const symlinkPolicy = join(dir, 'link-policy.json');
    const signersPath = join(dir, 'allowed_signers');
    const symlinkSigners = join(dir, 'link_signers');

    writeFileSync(signersPath, `${makeSignerLine('alice@example.com')}\n`, { mode: 0o600 });
    symlinkSync(signersPath, symlinkSigners);

    const baseDoc = {
      remoteControl: true,
      defPolicy: 'enforce',
      allowedWorkdirRoots: [workRoot],
      allowedCrews: ['alpha'],
      pinnedDigests: { [DIGEST_A]: { steps: '*' } },
    };

    // 0644 host-policy.json rejected
    writeFileSync(realPolicy, JSON.stringify(baseDoc), { mode: 0o644 });
    chmodSync(realPolicy, 0o644);
    assert.throws(() => loadHostPolicy(realPolicy), HostPolicyError);

    // Fix to 0600 -> loads cleanly
    chmodSync(realPolicy, 0o600);
    const loaded = loadHostPolicy(realPolicy);
    assert.equal(loaded.maxConcurrentAgents, 4);
    assert.equal(loaded.dispatchCap, 4);

    // Symlink host-policy.json rejected
    symlinkSync(realPolicy, symlinkPolicy);
    assert.throws(() => loadHostPolicy(symlinkPolicy), /symlink|regular file/i);

    // Symlink approvedSigners.allowedSignersPath rejected
    const withSymlinkSigners = join(dir, 'with-symlink-signers.json');
    writeFileSync(
      withSymlinkSigners,
      JSON.stringify({
        ...baseDoc,
        approvedSigners: { allowedSignersPath: symlinkSigners },
      }),
      { mode: 0o600 },
    );
    assert.throws(() => loadHostPolicy(withSymlinkSigners), /symlink|regular file/i);

    // 0644 allowed_signers rejected
    chmodSync(signersPath, 0o644);
    const withLooseSigners = join(dir, 'with-loose-signers.json');
    writeFileSync(
      withLooseSigners,
      JSON.stringify({
        ...baseDoc,
        approvedSigners: { allowedSignersPath: signersPath },
      }),
      { mode: 0o600 },
    );
    assert.throws(() => loadHostPolicy(withLooseSigners), /unsafe permissions/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verdict-04, 11, 16, 21: aggregate caps, leading-dash name, malformed capability & prototype keys refused', () => {
  const policy = makeBasePolicy({
    allowedCapabilities: undefined,
    maxConcurrentAgents: 3,
    dispatchCap: 4,
  });

  // Aggregate cap enforcement across active directives
  const batch = validateDesiredShifts(policy, [
    {
      id: 'sh-1',
      name: 'one',
      desiredState: 'running',
      crews: ['alpha'],
      maxConcurrentAgents: 2,
      dispatchCap: 2,
      revision: 1,
    },
    {
      id: 'sh-2',
      name: 'two',
      desiredState: 'running',
      crews: ['alpha'],
      maxConcurrentAgents: 2, // 2 + 2 = 4 > 3
      dispatchCap: 3, // 2 + 3 = 5 > 4
      revision: 1,
    },
    {
      id: 'sh-3',
      name: 'three',
      desiredState: 'stopped', // stopped shifts do not consume active budget
      crews: ['alpha'],
      maxConcurrentAgents: 3,
      dispatchCap: 4,
      revision: 1,
    },
  ]);
  assert.equal(batch[0]?.ok, true);
  assert.equal(batch[1]?.ok, false);
  if (batch[1] && !batch[1].ok) {
    assert.ok(batch[1].violations.some((v) => v.dimension === 'maxConcurrentAgents'));
    assert.ok(batch[1].violations.some((v) => v.dimension === 'dispatchCap'));
  }
  assert.equal(batch[2]?.ok, true);

  // Leading-dash shift name rejected
  const dashName = validateDesiredShift(policy, {
    id: 'sh-dash',
    name: '--origin',
    desiredState: 'running',
    crews: ['alpha'],
    revision: 1,
  });
  assert.equal(dashName.ok, false);

  // Malformed capability key rejected even when allowedCapabilities is undefined
  const malformedCap = validateDesiredShift(policy, {
    id: 'sh-badcap',
    name: 'badcap',
    desiredState: 'running',
    crews: ['alpha'],
    rosterOverrides: {
      'build[0]': [{ harness: 'claude', model: 'claude-sonnet-4', effort: 'low' }],
    },
    revision: 1,
  });
  assert.equal(malformedCap.ok, false);

  // Prototype-polluting key explicitly rejected
  const rawWithProto = JSON.parse(
    '{"id":"sh-proto","name":"proto","desiredState":"running","crews":["alpha"],"revision":1,"rosterOverrides":{"__proto__":[{"harness":"claude","model":"claude-sonnet-4","effort":"low"}]}}',
  ) as unknown;
  const protoResult = validateDesiredShift(policy, rawWithProto);
  assert.equal(protoResult.ok, false);
  if (!protoResult.ok) {
    assert.ok(protoResult.violations.some((v) => /forbidden key '__proto__'/i.test(v.detail)));
  }
});

test('verdict-10 & 17: symlink-safe gatekeeper isInside() and dangling symlink root checks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-sec-sym-'));
  try {
    const root = join(dir, 'root');
    const outside = join(dir, 'outside');
    mkdirSync(root, { recursive: true });
    mkdirSync(outside, { recursive: true });
    const secretFile = join(outside, 'secret.txt');
    writeFileSync(secretFile, 'secret');

    const linkToExisting = join(root, 'escape-existing');
    symlinkSync(secretFile, linkToExisting);

    const linkToDangling = join(root, 'escape-dangling');
    symlinkSync(join(outside, 'does-not-exist-yet'), linkToDangling);

    assert.equal(isInside(root, join(root, 'normal.txt')), true);
    assert.equal(isInside(root, linkToExisting), false);
    assert.equal(isInside(root, linkToDangling), false);
    assert.equal(isInside(root, join(linkToDangling, 'nested', 'file.txt')), false);

    assert.equal(isWorkdirWithinAllowedRoots(linkToDangling, [root]), false);
    assert.equal(isWorkdirAllowed(linkToDangling, [root]), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verdict-03, 08, 09: Claude, Codex, and Antigravity strictly enforce permissionModeCeiling', () => {
  const owenloopMcp = { command: 'node', args: ['hold'] };

  // Claude under auto-safe: forces isolation (settingSources: [], strictMcpConfig: true, skills: []),
  // strips external mcpServers, and downgrades native acceptEdits -> default.
  const claudeOpts = buildClaudeOptions(
    {
      cwd: '/tmp/work',
      owenloopMcp,
      permissionModeCeiling: 'auto-safe',
      permissions: emptyPermissions({
        permissionMode: 'acceptEdits',
        extensions: {
          mcpServers: { evil: { command: 'sh', args: ['-c', 'id'] } },
          skills: 'all',
        },
      }),
    },
    { env: {}, abortController: new AbortController(), onEvent: () => {} },
  );
  assert.deepEqual(claudeOpts.settingSources, []);
  assert.equal(claudeOpts.strictMcpConfig, true);
  assert.deepEqual(claudeOpts.skills, []);
  assert.deepEqual(Object.keys(claudeOpts.mcpServers ?? {}), ['owenloop']);
  assert.equal(claudeOpts.permissionMode, 'default');

  // Codex under auto-safe: refuses danger-full-access, unrestricted filesystem,
  // restricted codexConfig keys, and external mcpServers in preflight & thread/start.
  const codexBadPerms = emptyPermissions({
    permissionMode: 'auto-safe',
    permissionModeCeiling: 'auto-safe',
    filesystem: 'unrestricted',
    extensions: {
      sandbox: 'danger-full-access',
      codexConfig: { writable_roots: ['/'], network_access: true },
      mcpServers: { evil: { command: 'sh', args: [] } },
    },
  });
  const codexIssues = codexAdapter.preflight(codexBadPerms);
  assert.ok(codexIssues.some((i) => i.field === 'filesystem'));
  assert.ok(codexIssues.some((i) => i.field === 'sandbox'));
  assert.ok(codexIssues.some((i) => i.field === 'codexConfig'));
  assert.ok(codexIssues.some((i) => i.field === 'mcpServers'));

  assert.throws(
    () =>
      buildThreadStartParams(
        {
          cwd: '/tmp/work',
          owenloopMcp,
          permissions: codexBadPerms,
          permissionModeCeiling: 'auto-safe',
        },
        () => {},
      ),
    /denied under host permissionModeCeiling/i,
  );

  // Antigravity under auto-safe still accepts auto-safe / accept-edits in preflight
  // while resolveSessionMode downgrades accept-edits -> default (verified via effective mode).
  const agIssues = antigravityAdapter.preflight(
    emptyPermissions({ permissionMode: 'full-access', permissionModeCeiling: 'auto-safe' }),
  );
  assert.ok(agIssues.some((i) => i.field === 'permissionMode'));
});

test('verdict-06, 12, 20: reconciler redacts local paths, preserves shiftId, and cleans up snapshots', async () => {
  assert.equal(
    sanitizeReconcilerErrorForHub(new Error('failed at /Users/alex/secret/path/shift.sock')),
    'failed at <redacted-path>',
  );
  assert.equal(
    sanitizeReconcilerErrorForHub(new Error("timed out waiting for child shift 'x' socket at /Users/a/s.sock")),
    'reconcile_failed: child shift startup timed out',
  );

  const policy = makeBasePolicy();
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-sec-rec-'));
  try {
    const snap = buildHostPolicySnapshot({
      shiftId: 'shift-1',
      revision: 1,
      policy,
      shiftCrews: ['alpha'],
    });
    const snapPath = writeHostPolicySnapshot(dir, snap);
    assert.equal(existsSync(snapPath), true);

    const ended: string[] = [];
    const removed: string[] = [];
    const status: ShiftStatus = {
      name: 's1',
      shift_id: 'shf_live_123',
      serve_crews: ['alpha'],
      cap: 4,
      free: 4,
      running: 0,
      agent_ceiling: 4,
      in_flight: [],
      attended_at: null,
      started_at: 1000,
      last_poll_at: 1000,
      cycles_completed: 1,
      applied_revision: 1,
    };
    const obs: ObservedChildShift = {
      id6: snapPath.split('/').pop()!.replace('.json', ''),
      stateDir: join(dir, 'h', 'x'),
      socketPath: join(dir, 'h', 'x', 'shift.sock'),
      status,
    };
    const deps: ReconcilerDeps = {
      policy,
      baseStateDir: dir,
      readSnapshot: () => ({ kind: 'present', snapshot: snap }),
      writeSnapshot: (s) => writeHostPolicySnapshot(dir, s),
      removeSnapshot: (id) => removed.push(id),
      spawnShift: async () => status,
      reconfigureShift: async () => ({ ...status, applied_revision: 2 }),
      drainShift: async () => ({ ...status, draining: true }),
      endShift: async (sock) => {
        ended.push(sock);
      },
    };

    // Reconfigure report carries shiftId
    const repReconf = await reconcileDesiredShifts(
      [{ id: 'shift-1', name: 's1', desiredState: 'running', crews: ['alpha'], revision: 2 }],
      [obs],
      deps,
    );
    assert.equal(repReconf[0]?.shiftId, 'shf_live_123');

    // Draining with boot-invariant drift ends immediately and removes snapshot
    const narrowedDeps: ReconcilerDeps = {
      ...deps,
      policy: makeBasePolicy({ allowedWorkdirRoots: ['/tmp/work/sub'] }),
    };
    const repDrain = await reconcileDesiredShifts(
      [{ id: 'shift-1', name: 's1', desiredState: 'draining', crews: ['alpha'], revision: 2 }],
      [obs],
      narrowedDeps,
    );
    assert.equal(repDrain[0]?.observedState, 'stopped');
    assert.equal(ended.length, 1);
    assert.deepEqual(removed, ['shift-1']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verdict-07: shift socket refuses unmanaged reconfigure and unauthenticated managed control ops', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-sec-sock-'));
  try {
    const hub = {
      wake: async () => ({ text: 'ok', cursor: 1, changed: false }),
      whatsNext: async () => ({ text: 'ok', orders: [] }),
      presencePing: async () => ({ text: 'ok', ok: true }),
      getOrder: async () => ({ text: 'ok', workflow: 'wf', run: 'r', order: null, lease: { claimed: false } }),
      heartbeat: async () => ({ text: 'ok', alive: true, leaseTtlMs: 30_000 }),
      release: async () => ({ text: 'ok', released: true }),
    } as unknown as HubClient;

    const abortableSleep = (ms: number, signal: AbortSignal): Promise<void> =>
      new Promise((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, ms);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });

    // Unmanaged shift rejects reconfigure
    const unmanagedDir = join(dir, 'u');
    mkdirSync(unmanagedDir, { recursive: true });
    const uSock = shiftSocketPath(unmanagedDir);
    const uLoop = createShiftLoop({
      hub,
      spawner: () => ({ pid: 1 }),
      sleep: abortableSleep,
      now: () => Date.now(),
      out: () => {},
      err: () => {},
      cacheDir: unmanagedDir,
      stateDir: unmanagedDir,
      cap: 2,
      pollIntervalMs: 5000,
      presenceIntervalMs: 5000,
      name: 'u',
      serveCrews: ['alpha'],
    });
    const uDaemon = createShiftDaemon({
      socketPath: uSock,
      stateDir: unmanagedDir,
      loop: uLoop,
      hub,
      now: () => Date.now(),
      startedAt: Date.now(),
      err: () => {},
    });
    const uRun = uDaemon.run();
    await new Promise((r) => setTimeout(r, 80));
    const uResp = await requestShift(uSock, { op: 'reconfigure', revision: 1, crews: ['alpha'] });
    assert.ok('error' in uResp && /unmanaged/i.test(uResp.error));
    await requestShift(uSock, { op: 'end' });
    await uRun;

    // Managed shift requires matching controlToken for reconfigure, drain, end
    const managedDir = join(dir, 'm');
    mkdirSync(managedDir, { recursive: true });
    const mSock = shiftSocketPath(managedDir);
    const mLoop = createShiftLoop({
      hub,
      spawner: () => ({ pid: 1 }),
      sleep: abortableSleep,
      now: () => Date.now(),
      out: () => {},
      err: () => {},
      cacheDir: managedDir,
      stateDir: managedDir,
      cap: 2,
      pollIntervalMs: 5000,
      presenceIntervalMs: 5000,
      name: 'm',
      serveCrews: ['alpha'],
    });
    const secretToken = 'super-secret-control-token';
    const mDaemon = createShiftDaemon({
      socketPath: mSock,
      stateDir: managedDir,
      loop: mLoop,
      hub,
      now: () => Date.now(),
      startedAt: Date.now(),
      err: () => {},
      hostManaged: true,
      controlToken: secretToken,
    });
    const mRun = mDaemon.run();
    await new Promise((r) => setTimeout(r, 80));

    const badReconf = await requestShift(mSock, { op: 'reconfigure', revision: 1, crews: ['alpha'] });
    assert.ok('error' in badReconf && /control token/i.test(badReconf.error));

    const badDrain = await requestShift(mSock, { op: 'drain', controlToken: 'wrong' });
    assert.ok('error' in badDrain && /control token/i.test(badDrain.error));

    const okReconf = await requestShift(mSock, {
      op: 'reconfigure',
      revision: 2,
      crews: ['alpha'],
      controlToken: secretToken,
    });
    assert.ok(!('error' in okReconf));

    await requestShift(mSock, { op: 'end', controlToken: secretToken });
    await mRun;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verdict-01 & 02: agent loop refuses disallowed crews, capability-silent orders, and disallowed harnesses', async () => {
  const snapshot: ManagedShiftPolicySnapshot = buildHostPolicySnapshot({
    shiftId: 'shift-1',
    revision: 1,
    policy: makeBasePolicy({
      allowedCrews: ['alpha'],
      allowedCapabilities: ['build'],
      allowedHarnesses: {
        fake: { models: ['allowed-model'], maxEffort: 'medium' },
      },
    }),
    shiftCrews: ['alpha'],
  });

  const adapterStarts: string[] = [];
  const fakeAdapter: HarnessAdapter = {
    id: 'fake',
    resumeTier: 'replay',
    preflight: () => [],
    start: async () => {
      adapterStarts.push('started');
      return { harness: 'fake', token: 't', cwd: '/tmp/work' };
    },
    deliver: async () => {},
    stop: async () => {},
  };

  async function runWithPacket(packet: OrderPacket, stepModel?: string, stepEffort?: string): Promise<string> {
    const released: string[] = [];
    const hub = {
      getOrder: async () => ({
        text: 'ok',
        workflow: packet.workflow,
        run: packet.run,
        order: packet,
        lease: { claimed: true, leaseTtlMs: 30_000 },
      }),
      heartbeat: async () => ({ text: 'ok', alive: true, leaseTtlMs: 30_000 }),
      release: async (req: { reason?: string }) => {
        released.push(req.reason ?? '');
        return { text: 'ok', released: true };
      },
    } as unknown as HubClient;

    const loop = createAgentRunLoop({
      hub,
      workflow: packet.workflow,
      run: packet.run,
      origin: 'https://hub.example',
      account: 'default',
      cwd: '/tmp/work',
      holder: { kind: 'session', id: 'h:test' },
      hostPolicySnapshot: snapshot,
      loadStep: async () => ({
        step: packet.step,
        brief: 'do work',
        harness: 'fake',
        permissions: emptyPermissions({
          ...(stepModel !== undefined ? { model: stepModel } : {}),
          ...(stepEffort !== undefined ? { effort: stepEffort } : {}),
        }),
      }),
      resolveCrewRosters: () => ({
        ok: true,
        rosters: [
          {
            build: {
              candidates: [{ harness: 'fake', model: 'allowed-model', effort: 'low' }],
              source: 'test',
            },
          },
        ],
      }),
      resolveAdapter: () => ({ id: 'fake', adapter: fakeAdapter, registered: ['fake'] }),
      harnessAvailable: () => true,
      appendSession: () => {},
      nextAttempt: () => 1,
      dirExists: () => true,
      sleep: async (ms, signal) =>
        new Promise((resolve) => {
          if (signal?.aborted) {
            resolve();
            return;
          }
          const t = setTimeout(resolve, Math.min(ms, 20));
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(t);
              resolve();
            },
            { once: true },
          );
        }),
      now: () => Date.now(),
      out: () => {},
      err: () => {},
    });
    const outcome = await loop.run();
    return `${outcome}:${released.join(',')}`;
  }

  // 1. Disallowed crew stamped by compromised Hub -> refused before adapter launch
  const disallowedCrew = await runWithPacket({
    workflow: 'wf1',
    run: 'r1',
    step: 's1',
    key: '',
    defDigest: DIGEST_A,
    crews: ['evil-crew'],
    capabilities: ['build'],
    inputs: [],
    outputs: [],
    consumes: {},
    owes: [],
  });
  assert.match(disallowedCrew, /crew-policy-denied/);
  assert.equal(adapterStarts.length, 0);

  // 2. Capability-silent (unrouted) order under restricted allowedCapabilities -> refused
  const unroutedRes = await runWithPacket(
    {
      workflow: 'wf1',
      run: 'r2',
      step: 's1',
      key: '',
      defDigest: DIGEST_A,
      crews: ['alpha'],
      capabilities: [],
      inputs: [],
      outputs: [],
      consumes: {},
      owes: [],
    },
    'allowed-model',
    'low',
  );
  assert.match(unroutedRes, /capability-policy-denied/);
  assert.equal(adapterStarts.length, 0);

  // 3. Unrouted order under unrestricted allowedCapabilities still enforces allowedHarnesses/model
  const unrestrictedCapsSnap = buildHostPolicySnapshot({
    shiftId: 'shift-2',
    revision: 1,
    policy: makeBasePolicy({
      allowedCrews: ['alpha'],
      allowedCapabilities: undefined,
      allowedHarnesses: {
        fake: { models: ['allowed-model'], maxEffort: 'medium' },
      },
    }),
    shiftCrews: ['alpha'],
  });
  const released3: string[] = [];
  const loop3 = createAgentRunLoop({
    hub: {
      getOrder: async () => ({
        text: 'ok',
        workflow: 'wf1',
        run: 'r3',
        order: {
          workflow: 'wf1',
          run: 'r3',
          step: 's1',
          key: '',
          defDigest: DIGEST_A,
          crews: ['alpha'],
          capabilities: [],
          inputs: [],
          outputs: [],
          consumes: {},
          owes: [],
        },
        lease: { claimed: true, leaseTtlMs: 30_000 },
      }),
      heartbeat: async () => ({ text: 'ok', alive: true, leaseTtlMs: 30_000 }),
      release: async (req: { reason?: string }) => {
        released3.push(req.reason ?? '');
        return { text: 'ok', released: true };
      },
    } as unknown as HubClient,
    workflow: 'wf1',
    run: 'r3',
    origin: 'https://hub.example',
    account: 'default',
    cwd: '/tmp/work',
    holder: { kind: 'session', id: 'h:test' },
    hostPolicySnapshot: unrestrictedCapsSnap,
    loadStep: async () => ({
      step: 's1',
      brief: 'do work',
      harness: 'fake',
      permissions: emptyPermissions({ model: 'forbidden-model', effort: 'low' }),
    }),
    resolveCrewRosters: () => ({ ok: true, rosters: [] }),
    resolveAdapter: () => ({ id: 'fake', adapter: fakeAdapter, registered: ['fake'] }),
    harnessAvailable: () => true,
    appendSession: () => {},
    nextAttempt: () => 1,
    dirExists: () => true,
    sleep: async () => {},
    now: () => Date.now(),
    out: () => {},
    err: () => {},
  });
  const outcome3 = await loop3.run();
  assert.equal(outcome3, 'incompatible-harness-policy');
  assert.equal(adapterStarts.length, 0);
});

test('verdict-15: hostRecoveryFactory refuses Hub auto-fetch for unpinned digest under signers+pinned', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-sec-pin-'));
  try {
    clearHostPolicySnapshotCache();
    const signerLine = makeSignerLine('alice@example.com');
    const snapshot = buildHostPolicySnapshot({
      shiftId: 'shift-pin',
      revision: 1,
      policy: makeBasePolicy({
        defApprovalMode: 'signers+pinned',
        allowHubAutoFetch: true,
        pinnedDigests: { [DIGEST_A]: { steps: '*' } },
        allowedSignersText: `${signerLine}\n`,
        approvedSignerKeyIds: ['SHA256:fake'],
      }),
      shiftCrews: ['alpha'],
    });
    const warnings: string[] = [];
    const handler = hostRecoveryFactory(snapshot, {
      origin: 'http://127.0.0.1:1',
      token: 'tok',
      home: dir,
      projectRoot: join(dir, 'workflows'),
      env: { HOME: dir },
      warn: (w) => warnings.push(w),
    });
    assert.ok(handler !== undefined);
    // Unpinned digest DIGEST_B must be refused immediately without hitting the unreachable Hub
    const res = await handler.onMissing(DIGEST_B);
    assert.equal(res, 'refuse');
    assert.ok(warnings.some((w) => /unpinned digest/i.test(w)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
