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
import { resolveHostSupervisedInvariants } from '../src/shift/runtime.ts';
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

    // 2. runtime supervised invariants: parent baseStateDir, execReserve=0, serveCommands=false, skipOrgTrustSync, disableRosterCacheWrites
    const inv = resolveHostSupervisedInvariants({
      snapshot,
      stateDir: shiftStateDir,
      baseStateDir: shiftStateDir, // simulating --state-dir <base>/h/<id6>
      requestedExecReserve: 2,
      requestedAllowedWorkdirRoots: ['/some/other/root'],
      requestedServeCommands: true,
    });
    assert.equal(inv.hostManaged, true);
    assert.equal(inv.siblingBaseStateDir, baseStateDir);
    assert.equal(inv.execReserve, 0);
    assert.equal(inv.serveCommands, false);
    assert.deepEqual(inv.allowedWorkdirRoots, [join(dir, 'work')]);
    assert.equal(inv.skipOrgTrustSync, true);
    assert.equal(inv.disableRosterCacheWrites, true);

    // 3. spawn.ts propagates OWENLOOP_HOST_POLICY_SNAPSHOT to child workers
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

      // Initial status omits `draining` when false and carries initial applied_revision
      const st0 = (await requestShift(socketPath, { op: 'status' }, { timeoutMs: 2_000 })) as ShiftStatus;
      assert.equal(Object.prototype.hasOwnProperty.call(st0, 'draining'), false);
      assert.equal(st0.applied_revision, 1);
      assert.deepEqual(st0.serve_crews, ['crew-a']);
      assert.equal(st0.cap, 4);
      assert.equal(st0.agent_ceiling, 2);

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
