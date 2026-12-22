import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  HOST_POLICY_SNAPSHOT_ENV,
  clearHostPolicySnapshotCache,
  writeHostPolicySnapshot,
} from '../src/host/snapshot.ts';
import type { HubClient } from '../src/hub/client.ts';
import { requestShift } from '../src/shift/client.ts';
import { createShiftLoop } from '../src/shift/loop.ts';
import type { ShiftStatus } from '../src/shift/protocol.ts';
import { resolveHostSupervisedInvariants, validateHostSupervisedScopes } from '../src/shift/runtime.ts';
import { createShiftDaemon } from '../src/shift/server.ts';
import { buildSpawnPlan } from '../src/shift/spawn.ts';
import {
  hostShiftDir,
  listManagedStateDirs,
  managedShiftStateDir,
} from '../src/shift/state.ts';

function shortTempDir(prefix: string): string {
  const root = process.env['OWENLOOP_COMMAND_SANDBOX'] === '1' ? tmpdir() : '/tmp';
  return mkdtempSync(join(root, prefix));
}

function makeFakeHub(): { hub: HubClient; whatsNextCalls: number; wakeCalls: number } {
  const state = { whatsNextCalls: 0, wakeCalls: 0 };
  const hub: HubClient = {
    whatsNext: async () => {
      state.whatsNextCalls += 1;
      return { text: 'ok', orders: [] };
    },
    getOrder: async () => ({ text: 'ok', workflow: 'wf', run: 'r', order: null, lease: { claimed: false } }),
    heartbeat: async () => ({ text: 'ok', alive: true, leaseTtlMs: 30_000 }),
    release: async () => ({ text: 'ok', released: true }),
    submit: async () => ({ text: 'ok', closed: true }),
    reject: async () => ({ text: 'ok', ok: true }),
    ask: async () => ({ text: 'ok', ok: true }),
    requestApproval: async () => ({ text: 'ok', ok: true, status: 'denied' }),
    answerApproval: async () => ({ text: 'ok', ok: true }),
    listPendingApprovals: async () => ({ text: 'ok', approvals: [] }),
    reportResolution: async () => ({
      text: 'ok',
      workflow: 'wf',
      run: 'r',
      step: 's',
      recorded: true,
      claimed: true,
    }),
    whoami: async () => ({
      text: 'ok',
      orgId: 'o',
      orgName: 'org',
      actor: { id: 'a', kind: 'agent', role: 'agent', scopes: [] },
      tokenStatus: 'active',
      authMethod: 'token',
    }),
    wake: async (cursor) => {
      state.wakeCalls += 1;
      return { text: 'ok', changed: true, cursor: (cursor ?? 0) + 1 };
    },
    presencePing: async () => ({ text: 'ok', ok: true, name: 'managed-1', lastSeen: Date.now() }),
    putFileArtifact: async () => ({ text: 'ok', __file: 'f', hash: 'h', size: 1, contentType: 'text/plain' }),
  };
  return {
    hub,
    get whatsNextCalls() {
      return state.whatsNextCalls;
    },
    get wakeCalls() {
      return state.wakeCalls;
    },
  };
}

test('host shift controls: reconfigure and drain ops, h/* discovery, execReserve 0, no org-trust sync', async () => {
  const dir = shortTempDir('ol-hsc-');
  try {
    clearHostPolicySnapshotCache();
    const baseStateDir = join(dir, 'state');
    const shiftStateDir = hostShiftDir(baseStateDir, 'shift-managed-1');
    const userShiftDir = managedShiftStateDir(baseStateDir, 'shf_aabbccdd');
    mkdirSync(shiftStateDir, { recursive: true });
    mkdirSync(userShiftDir, { recursive: true });

    // Write snapshot into disjoint h-policy/
    const snapshot = {
      version: 1 as const,
      shiftId: 'shift-managed-1',
      revision: 1,
      approvedSignerKeyIds: [],
      policy: {
        defPolicy: 'enforce' as const,
        artifactPolicy: 'enforce' as const,
        allowCommandLane: false as const,
        permissionModeCeiling: 'auto-safe' as const,
        allowedWorkdirRoots: [join(dir, 'work')],
        pinnedDigests: { ['a'.repeat(64)]: { steps: '*' as const } },
        defApprovalMode: 'pinned' as const,
        allowHubAutoFetch: false,
      },
      rosterOverrides: {},
    };
    const snapshotPath = writeHostPolicySnapshot(baseStateDir, snapshot);

    // 1. listManagedStateDirs discovers s/* and h/* and NEVER h-policy/
    const discovered = listManagedStateDirs(baseStateDir);
    assert.ok(discovered.includes(baseStateDir));
    assert.ok(discovered.includes(userShiftDir));
    assert.ok(discovered.includes(shiftStateDir));
    assert.equal(discovered.some((p) => p.includes('h-policy')), false);

    // 2. runtime supervised invariants: parent baseStateDir, execReserve=0, serveCommands=false,
    //    projectRoot under allowedWorkdirRoots[0]/workflows, skipOrgTrustSync, disableRosterCacheWrites
    const inv = resolveHostSupervisedInvariants({
      snapshot,
      stateDir: shiftStateDir,
      baseStateDir: shiftStateDir, // simulating --state-dir <base>/h/<id6>
      requestedExecReserve: 2,
      requestedAllowedWorkdirRoots: ['/some/other/root'],
      requestedServeCommands: true,
      cwd: shiftStateDir,
    });
    assert.equal(inv.hostManaged, true);
    assert.equal(inv.siblingBaseStateDir, baseStateDir);
    assert.equal(inv.execReserve, 0);
    assert.equal(inv.serveCommands, false);
    assert.deepEqual(inv.allowedWorkdirRoots, [join(dir, 'work')]);
    assert.equal(inv.projectRoot, join(dir, 'work', 'workflows'));
    assert.equal(inv.skipOrgTrustSync, true);
    assert.equal(inv.disableRosterCacheWrites, true);

    // 2b. When allowCommandLane === true, supervised invariants preserve requestedExecReserve,
    //     requestedServeCommands, and projectRoot under allowedWorkdirRoots[0]/workflows
    const invCmdEnabled = resolveHostSupervisedInvariants({
      snapshot: {
        ...snapshot,
        policy: { ...snapshot.policy, allowCommandLane: true },
      },
      stateDir: shiftStateDir,
      baseStateDir: shiftStateDir,
      requestedExecReserve: 2,
      requestedAllowedWorkdirRoots: ['/some/other/root'],
      requestedServeCommands: true,
      cwd: shiftStateDir,
    });
    assert.equal(invCmdEnabled.hostManaged, true);
    assert.equal(invCmdEnabled.execReserve, 2);
    assert.equal(invCmdEnabled.serveCommands, true);
    assert.deepEqual(invCmdEnabled.allowedWorkdirRoots, [join(dir, 'work')]);
    assert.equal(invCmdEnabled.projectRoot, join(dir, 'work', 'workflows'));

    // 2c. Unmanaged shifts (and managed snapshots with empty roots) resolve projectRoot from cwd
    const invUnmanaged = resolveHostSupervisedInvariants({
      snapshot: undefined,
      stateDir: userShiftDir,
      baseStateDir,
      requestedExecReserve: 1,
      requestedAllowedWorkdirRoots: [join(dir, 'work')],
      requestedServeCommands: true,
      cwd: shiftStateDir,
    });
    assert.equal(invUnmanaged.hostManaged, false);
    assert.equal(invUnmanaged.projectRoot, join(shiftStateDir, 'workflows'));

    const invEmptyRoots = resolveHostSupervisedInvariants({
      snapshot: {
        ...snapshot,
        policy: { ...snapshot.policy, allowedWorkdirRoots: [] },
      },
      stateDir: shiftStateDir,
      baseStateDir: shiftStateDir,
      requestedExecReserve: 1,
      requestedAllowedWorkdirRoots: [],
      requestedServeCommands: true,
      cwd: shiftStateDir,
    });
    assert.equal(invEmptyRoots.hostManaged, true);
    assert.equal(invEmptyRoots.projectRoot, join(shiftStateDir, 'workflows'));

    // 3. spawn.ts propagates OWENLOOP_HOST_POLICY_SNAPSHOT and cwd = allowedWorkdirRoots[0] to child workers
    const plan = buildSpawnPlan(
      { workflow: 'wf', run: 'r1', kind: 'agent-run' },
      'http://127.0.0.1:1',
      'acct1',
      '/bin/owenloop',
      process.execPath,
      'shf_1',
      undefined,
      inv.allowedWorkdirRoots,
      snapshotPath,
    );
    assert.equal(plan.options.env[HOST_POLICY_SNAPSHOT_ENV], snapshotPath);
    assert.equal(plan.options.cwd, inv.allowedWorkdirRoots[0]);

    // 4. Live shift daemon over Unix socket: status omits `draining` when false,
    //    `reconfigure` atomically updates crews/caps/revision, `drain` sets `draining: true`
    //    and suppresses further `whats_next` claims.
    const fakeHub = makeFakeHub();
    let rosterRefreshes = 0;
    const loop = createShiftLoop({
      hub: fakeHub.hub,
      spawner: () => ({ pid: 99999 }),
      sleep: (ms, signal) =>
        new Promise<void>((resolve, reject) => {
          if (signal.aborted) {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
            return;
          }
          const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          }, ms);
          const onAbort = () => {
            clearTimeout(timer);
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          };
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      now: () => Date.now(),
      out: () => {},
      err: () => {},
      cacheDir: join(dir, 'cache'),
      stateDir: shiftStateDir,
      cap: 4,
      maxConcurrentAgents: 2,
      execReserve: 0,
      serveCrews: ['crew-a'],
      name: 'managed-1',
      pollIntervalMs: 50,
      presenceIntervalMs: 60_000,
      refreshRostersOnWake: true,
      initialRevision: 1,
      computeServeCapabilities: () => {
        rosterRefreshes += 1;
        return ['build'];
      },
    });

    const socketPath = join(shiftStateDir, 'shift.sock');
    let listeningResolve!: () => void;
    const listening = new Promise<void>((r) => { listeningResolve = r; });
    let reconfigureHookCalls = 0;
    const daemon = createShiftDaemon({
      socketPath,
      stateDir: shiftStateDir,
      loop,
      hub: fakeHub.hub,
      now: () => Date.now(),
      startedAt: Date.now(),
      shiftId: 'shf_managed',
      origin: 'http://127.0.0.1:1',
      err: () => {},
      onListening: () => listeningResolve(),
      hostManaged: true,
      onReconfigure: () => {
        reconfigureHookCalls += 1;
      },
    });

    const daemonPromise = daemon.run();
    try {
      await listening;

      // Initial status omits `draining` when false and carries initial applied_revision,
      // max_concurrent_agents, and exec_reserve from createShiftLoop.
      const st0 = (await requestShift(socketPath, { op: 'status' }, { timeoutMs: 2_000 })) as ShiftStatus;
      assert.equal(Object.prototype.hasOwnProperty.call(st0, 'draining'), false);
      assert.equal(st0.applied_revision, 1);
      assert.deepEqual(st0.serve_crews, ['crew-a']);
      assert.equal(st0.cap, 4);
      assert.equal(st0.agent_ceiling, 2);
      assert.equal(st0.max_concurrent_agents, 2);
      assert.equal(st0.exec_reserve, 0);

      // Direct crew mutation ops are rejected on host-managed shifts; crew scope is controlled via reconfigure.
      for (const req of [
        { op: 'clock_in' as const, name: 'hijacked', serve_crews: ['crew-evil'] },
        { op: 'add_crews' as const, crews: ['crew-evil'] },
        { op: 'remove_crews' as const, crews: ['crew-a'] },
      ]) {
        const res = (await requestShift(socketPath, req, { timeoutMs: 2_000 })) as { error?: string };
        assert.equal(typeof res.error, 'string', `expected host-managed shift to reject ${req.op}`);
        assert.match(res.error ?? '', /reconfigure/i);
      }
      const stAfterRejected = (await requestShift(socketPath, { op: 'status' }, { timeoutMs: 2_000 })) as ShiftStatus;
      assert.deepEqual(stAfterRejected.serve_crews, ['crew-a']);

      // Reconfigure updates crews, cap, maxConcurrentAgents, revision
      const st1 = (await requestShift(
        socketPath,
        {
          op: 'reconfigure',
          revision: 5,
          crews: ['crew-a', 'crew-b'],
          dispatchCap: 6,
          maxConcurrentAgents: 3,
        },
        { timeoutMs: 2_000 },
      )) as ShiftStatus;
      assert.equal(reconfigureHookCalls, 1);
      assert.equal(st1.applied_revision, 5);
      assert.deepEqual(st1.serve_crews, ['crew-a', 'crew-b']);
      assert.equal(st1.cap, 6);
      assert.equal(st1.agent_ceiling, 3);
      assert.equal(st1.max_concurrent_agents, 3);
      assert.equal(st1.exec_reserve, 0);
      assert.equal(Object.prototype.hasOwnProperty.call(st1, 'draining'), false);

      // Drain flips draining: true, updates applied_revision when provided, and suppresses new claims
      const st2 = (await requestShift(socketPath, { op: 'drain', revision: 7 }, { timeoutMs: 2_000 })) as ShiftStatus;
      assert.equal(st2.draining, true);
      assert.equal(st2.applied_revision, 7);
      const beforeCalls = fakeHub.whatsNextCalls;
      await loop.iterate();
      assert.equal(fakeHub.whatsNextCalls, beforeCalls, 'draining shift must not claim new orders');
      assert.ok(rosterRefreshes >= 2, 'reconfigure/wake must refresh served capabilities');

      // Clean end
      const endRes = await requestShift(socketPath, { op: 'end' }, { timeoutMs: 2_000 });
      assert.deepEqual(endRes, { ok: true, ended: true });
    } finally {
      daemon.stop('end');
      await daemonPromise;
    }
  } finally {
    clearHostPolicySnapshotCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('host-managed shift scope ceilings fail closed at startup and reject live widening/clearing even if snapshot is rewritten', async () => {
  // Startup & reconfigure pure ceiling helper checks
  assert.equal(
    validateHostSupervisedScopes(['repo-a'], { allowedScopes: ['repo-a', 'repo-b'], shiftScopes: ['repo-a'] }),
    undefined,
  );
  assert.match(
    validateHostSupervisedScopes([], { allowedScopes: ['repo-a', 'repo-b'] }) ?? '',
    /cannot run unfiltered/,
  );
  assert.match(
    validateHostSupervisedScopes(['repo-c'], { allowedScopes: ['repo-a', 'repo-b'] }) ?? '',
    /not in sealed host allowedScopes/,
  );
  assert.match(
    validateHostSupervisedScopes([], { shiftScopes: ['repo-a'] }) ?? '',
    /cannot omit or clear sealed shiftScopes/,
  );
  assert.match(
    validateHostSupervisedScopes(['repo-a', 'repo-b'], { shiftScopes: ['repo-a'] }) ?? '',
    /not in sealed shiftScopes/,
  );

  // Daemon-level proof: even if the on-disk snapshot is rewritten with wider scopes,
  // boot-sealed ceilings reject live widening/clearing while permitting strict narrowing.
  const dir = shortTempDir('ol-hsc-s-');
  try {
    const stateDir = join(dir, 'h', 'aa11bb');
    mkdirSync(stateDir, { recursive: true });
    const socketPath = join(stateDir, 'shift.sock');
    const fakeHub = makeFakeHub();
    const bootAllowedScopes = Object.freeze(['repo-a', 'repo-b', 'repo-c']);
    const bootShiftScopes = Object.freeze(['repo-a', 'repo-b']);
    const loop = createShiftLoop({
      hub: fakeHub.hub,
      spawner: () => ({ pid: 99999 }),
      sleep: (ms, signal) =>
        new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, ms);
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true },
          );
        }),
      now: () => 1_000,
      out: () => {},
      err: () => {},
      cacheDir: join(dir, 'cache'),
      stateDir,
      cap: 4,
      maxConcurrentAgents: 2,
      execReserve: 0,
      serveCrews: ['crew-a'],
      serveScopes: ['repo-a', 'repo-b'],
      name: 'scoped-host-shift',
      pollIntervalMs: 60_000,
      presenceIntervalMs: 60_000,
      initialRevision: 1,
    });
    let listening!: () => void;
    const ready = new Promise<void>((r) => { listening = r; });
    const daemon = createShiftDaemon({
      socketPath,
      stateDir,
      loop,
      hub: fakeHub.hub,
      now: () => 1_000,
      startedAt: 1_000,
      hostManaged: true,
      err: () => {},
      onListening: () => listening(),
      onReconfigure: (req) => {
        const effectiveNext = req.scopes !== undefined ? req.scopes : (loop.getServeScopes?.() ?? []);
        const bootErr = validateHostSupervisedScopes(effectiveNext, {
          allowedScopes: bootAllowedScopes,
          shiftScopes: bootShiftScopes,
        });
        if (bootErr !== undefined) throw new Error(bootErr);
      },
    });
    const daemonPromise = daemon.run();
    try {
      await ready;

      // Widening beyond bootShiftScopes rejected even though repo-c is in allowedScopes.
      const widened = (await requestShift(
        socketPath,
        { op: 'reconfigure', revision: 2, crews: ['crew-a'], scopes: ['repo-a', 'repo-c'] },
        { timeoutMs: 2_000 },
      )) as { error?: string };
      assert.match(widened.error ?? '', /not in sealed shiftScopes/);

      // Clearing scopes rejected.
      const cleared = (await requestShift(
        socketPath,
        { op: 'reconfigure', revision: 2, crews: ['crew-a'], scopes: [] },
        { timeoutMs: 2_000 },
      )) as { error?: string };
      assert.match(cleared.error ?? '', /cannot run unfiltered|cannot omit or clear sealed shiftScopes/);

      // Strict narrowing succeeds.
      const narrowed = (await requestShift(
        socketPath,
        { op: 'reconfigure', revision: 2, crews: ['crew-a'], scopes: ['repo-a'] },
        { timeoutMs: 2_000 },
      )) as ShiftStatus;
      assert.deepEqual(narrowed.serve_scopes, ['repo-a']);
    } finally {
      daemon.stop('end');
      await daemonPromise;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('host shift controls: live ShiftDaemon status reports max_concurrent_agents and exec_reserve under non-zero execReserve', async () => {
  const dir = shortTempDir('ol-hsc-r-');
  try {
    const stateDir = join(dir, 'h', 'cc22dd');
    mkdirSync(stateDir, { recursive: true });
    const socketPath = join(stateDir, 'shift.sock');
    const fakeHub = makeFakeHub();
    const loop = createShiftLoop({
      hub: fakeHub.hub,
      spawner: () => ({ pid: 99999 }),
      sleep: (ms, signal) =>
        new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, ms);
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true },
          );
        }),
      now: () => 1_000,
      out: () => {},
      err: () => {},
      cacheDir: join(dir, 'cache'),
      stateDir,
      cap: 4,
      maxConcurrentAgents: 4,
      execReserve: 1,
      serveCrews: ['crew-a'],
      name: 'cmd-enabled-shift',
      pollIntervalMs: 60_000,
      presenceIntervalMs: 60_000,
      initialRevision: 1,
    });
    let listening!: () => void;
    const ready = new Promise<void>((r) => { listening = r; });
    const daemon = createShiftDaemon({
      socketPath,
      stateDir,
      loop,
      hub: fakeHub.hub,
      now: () => 1_000,
      startedAt: 1_000,
      hostManaged: true,
      err: () => {},
      onListening: () => listening(),
    });
    const daemonPromise = daemon.run();
    try {
      await ready;

      const st0 = (await requestShift(socketPath, { op: 'status' }, { timeoutMs: 2_000 })) as ShiftStatus;
      assert.equal(st0.cap, 4);
      assert.equal(st0.agent_ceiling, 3);
      assert.equal(st0.max_concurrent_agents, 4);
      assert.equal(st0.exec_reserve, 1);

      const st1 = (await requestShift(
        socketPath,
        { op: 'reconfigure', revision: 2, crews: ['crew-a'], dispatchCap: 4, maxConcurrentAgents: 2 },
        { timeoutMs: 2_000 },
      )) as ShiftStatus;
      assert.equal(st1.cap, 4);
      assert.equal(st1.agent_ceiling, 2);
      assert.equal(st1.max_concurrent_agents, 2);
      assert.equal(st1.exec_reserve, 1);

      // Clamping: when dispatchCap drops to 1, effective exec_reserve becomes 0 and agent_ceiling becomes 1.
      const st2 = (await requestShift(
        socketPath,
        { op: 'reconfigure', revision: 3, crews: ['crew-a'], dispatchCap: 1, maxConcurrentAgents: 2 },
        { timeoutMs: 2_000 },
      )) as ShiftStatus;
      assert.equal(st2.cap, 1);
      assert.equal(st2.agent_ceiling, 1);
      assert.equal(st2.max_concurrent_agents, 2);
      assert.equal(st2.exec_reserve, 0);
    } finally {
      daemon.stop('end');
      await daemonPromise;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
