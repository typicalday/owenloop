import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createHostLoop } from '../src/host/loop.ts';
import type { HostPolicy } from '../src/host/policy.ts';
import {
  buildManagedShiftSpawnArgs,
  createDefaultReconcilerDeps,
  discoverObservedHostShifts,
  isObservedShiftUnreachable,
  reconcileDesiredShifts,
  type LiveObservedChildShift,
  type ReconcilerDeps,
  type UnreachableObservedChildShift,
} from '../src/host/reconciler.ts';
import {
  buildHostPolicySnapshot,
  HOST_SHIFT_CONTROL_TOKEN_ENV,
  type ManagedShiftPolicySnapshot,
} from '../src/host/snapshot.ts';
import { deriveHostShiftId6, validateDesiredShift } from '../src/host/validator.ts';
import type { HubClient } from '../src/hub/client.ts';
import {
  HubError,
  type DesiredShift,
  type HostEnvelope,
  type ObservedShiftReport,
} from '../src/hub/types.ts';
import { ShiftClientError, shiftSocketPath } from '../src/shift/client.ts';
import type { ShiftRequest, ShiftResponse, ShiftStatus } from '../src/shift/protocol.ts';
import { hostShiftDir } from '../src/shift/state.ts';

function samplePolicy(): HostPolicy {
  return {
    remoteControl: true,
    defPolicy: 'enforce',
    artifactPolicy: 'enforce',
    allowCommandLane: false,
    permissionModeCeiling: 'auto-safe',
    allowedWorkdirRoots: ['/tmp/work'],
    allowedCrews: ['alpha', 'beta'],
    allowedCapabilities: ['build', 'review'],
    allowedHarnesses: {
      fake: { models: ['m1', 'm2'], maxEffort: 'high' },
    },
    maxConcurrentAgents: 3,
    dispatchCap: 4,
    pinnedDigests: { ['a'.repeat(64)]: { steps: '*' } },
    defApprovalMode: 'pinned',
    allowHubAutoFetch: false,
    approvedSignerKeyIds: [],
  };
}

function makeShiftStatus(overrides: Partial<ShiftStatus> = {}): ShiftStatus {
  return {
    name: 'shift-a',
    shift_id: 'shf_test1',
    serve_crews: ['alpha'],
    cap: 4,
    free: 4,
    running: 0,
    agent_ceiling: 3,
    in_flight: [],
    attended_at: null,
    started_at: 1000,
    last_poll_at: null,
    cycles_completed: 0,
    applied_revision: 1,
    ...overrides,
  };
}

test('host reconciler: converges desired shifts idempotently across revisions', async () => {
  const policy = samplePolicy();
  const events: string[] = [];
  const snapshotsWritten: Array<{ shiftId: string; revision: number }> = [];

  const live = new Map<string, LiveObservedChildShift>();
  const deps: ReconcilerDeps = {
    policy,
    baseStateDir: '/tmp/base',
    now: () => 1_700_000_000_000,
    writeSnapshot(snap) {
      snapshotsWritten.push({ shiftId: snap.shiftId, revision: snap.revision });
      events.push(`snapshot:${snap.shiftId}@${snap.revision}`);
      return `/tmp/base/h-policy/${deriveHostShiftId6(snap.shiftId)}.json`;
    },
    async spawnShift(params) {
      events.push(`spawn:${params.shift.id}@${params.shift.revision}`);
      const status = makeShiftStatus({
        name: params.shift.name,
        serve_crews: params.shift.crews,
        applied_revision: params.shift.revision,
        cap: params.effectiveDispatchCap ?? 4,
        agent_ceiling: params.effectiveMaxConcurrentAgents ?? 3,
      });
      const id6 = deriveHostShiftId6(params.shift.id);
      live.set(id6, { id6, stateDir: params.stateDir, socketPath: params.socketPath, status });
      return status;
    },
    async reconfigureShift(socketPath, params) {
      events.push(`reconfigure:${socketPath}@${params.revision}`);
      for (const obs of live.values()) {
        if (obs.socketPath === socketPath) {
          obs.status = {
            ...obs.status,
            serve_crews: params.crews,
            applied_revision: params.revision,
            ...(params.dispatchCap !== undefined ? { cap: params.dispatchCap } : {}),
            ...(params.maxConcurrentAgents !== undefined ? { agent_ceiling: params.maxConcurrentAgents } : {}),
          };
          delete obs.status.draining;
          return obs.status;
        }
      }
      throw new Error('socket not found');
    },
    async drainShift(socketPath, revision) {
      events.push(`drain:${socketPath}@${String(revision ?? '')}`);
      for (const obs of live.values()) {
        if (obs.socketPath === socketPath) {
          obs.status = {
            ...obs.status,
            draining: true,
            ...(revision !== undefined ? { applied_revision: revision } : {}),
          };
          return obs.status;
        }
      }
      throw new Error('socket not found');
    },
    async endShift(socketPath) {
      events.push(`end:${socketPath}`);
      for (const [k, obs] of live.entries()) {
        if (obs.socketPath === socketPath) live.delete(k);
      }
    },
  };

  // Seed an orphan shift not in desired set — reconciler must end it.
  live.set('dead00', {
    id6: 'dead00',
    stateDir: '/tmp/base/h/dead00',
    socketPath: '/tmp/base/h/dead00/shift.sock',
    status: makeShiftStatus({ name: 'orphan' }),
  });

  const shiftA1: DesiredShift = {
    id: 'shift-a',
    name: 'Alpha',
    desiredState: 'running',
    crews: ['alpha'],
    rosterOverrides: { build: [{ harness: 'fake', model: 'm1', effort: 'high' }] },
    maxConcurrentAgents: 2,
    dispatchCap: 3,
    revision: 1,
  };
  const deniedB: DesiredShift = {
    id: 'shift-b',
    name: 'Denied',
    desiredState: 'running',
    crews: ['forbidden-crew'],
    revision: 1,
  };

  // 1. Initial converge: spawns shift-a, denies shift-b (no spawn), ends orphan.
  const r1 = await reconcileDesiredShifts([shiftA1, deniedB], [...live.values()], deps);
  assert.equal(r1.length, 2);
  assert.equal(r1[0]!.observedState, 'running');
  assert.equal(r1[0]!.appliedRevision, 1);
  assert.equal(r1[1]!.observedState, 'policy_denied');
  assert.ok(r1[1]!.violations?.some((v) => v.dimension === 'crew'));
  assert.ok(events.includes('spawn:shift-a@1'));
  assert.ok(events.includes('end:/tmp/base/h/dead00/shift.sock'));
  assert.equal(events.some((e) => e.includes('spawn:shift-b')), false);

  // 2. Idempotent pass on identical revision: zero writes, zero spawns/reconfigures/ends.
  events.splice(0);
  const r2 = await reconcileDesiredShifts([shiftA1], [...live.values()], deps);
  assert.equal(r2[0]!.observedState, 'running');
  assert.equal(r2[0]!.appliedRevision, 1);
  assert.equal(events.length, 0);

  // 3. Revision bump -> rewrites snapshot then sends reconfigure.
  const shiftA2: DesiredShift = { ...shiftA1, crews: ['alpha', 'beta'], revision: 2 };
  const r3 = await reconcileDesiredShifts([shiftA2], [...live.values()], deps);
  assert.equal(r3[0]!.observedState, 'running');
  assert.equal(r3[0]!.appliedRevision, 2);
  assert.equal(events[0], 'snapshot:shift-a@2');
  assert.ok(events[1]!.startsWith('reconfigure:'));

  // 4. Draining transition updates appliedRevision to shift.revision (and idempotent second pass).
  events.splice(0);
  const shiftA3: DesiredShift = { ...shiftA2, desiredState: 'draining', revision: 3 };
  const r4 = await reconcileDesiredShifts([shiftA3], [...live.values()], deps);
  assert.equal(r4[0]!.observedState, 'draining');
  assert.equal(r4[0]!.appliedRevision, 3);
  assert.equal(events.filter((e) => e.startsWith('drain:')).length, 1);

  events.splice(0);
  const r4b = await reconcileDesiredShifts([shiftA3], [...live.values()], deps);
  assert.equal(r4b[0]!.observedState, 'draining');
  assert.equal(r4b[0]!.appliedRevision, 3);
  assert.equal(events.length, 0);

  // 5. Stopped transition -> sends end; second pass is idempotent no-op.
  events.splice(0);
  const shiftA4: DesiredShift = { ...shiftA3, desiredState: 'stopped', revision: 4 };
  const r5 = await reconcileDesiredShifts([shiftA4], [...live.values()], deps);
  assert.equal(r5[0]!.observedState, 'stopped');
  assert.equal(events.filter((e) => e.startsWith('end:')).length, 1);
  assert.equal(live.size, 0);

  events.splice(0);
  const r5b = await reconcileDesiredShifts([shiftA4], [...live.values()], deps);
  assert.equal(r5b[0]!.observedState, 'stopped');
  assert.equal(events.length, 0);

  // 6. Duplicate shift id: first valid stays running, later duplicate is policy_denied without killing first.
  const r6 = await reconcileDesiredShifts([shiftA1, { ...shiftA1 }], [...live.values()], deps);
  assert.equal(r6[0]!.observedState, 'running');
  assert.equal(r6[1]!.observedState, 'policy_denied');
  assert.ok(r6[1]!.violations?.some((v) => v.dimension === 'shape'));
  assert.equal(live.size, 1);
});

test('host loop: wake cursor change refreshes rosters and desired shifts and 429 backs off', async () => {
  let mono = 10_000;
  let envelopeCalls = 0;
  let wakeCalls = 0;
  let rosterSyncCalls = 0;
  let desiredCalls = 0;
  const reported: ObservedShiftReport[][] = [];

  type WakeStep = { changed: boolean; cursor: number } | { error: Error };
  const wakePlan: WakeStep[] = [
    { changed: true, cursor: 1 },
    { changed: false, cursor: 1 },
    { changed: true, cursor: 2 },
    { error: new HubError(429, 'rate limited', 'rate_limited', 15_000) },
    { changed: false, cursor: 2 },
    { error: new Error('ECONNREFUSED hub unreachable') },
  ];
  let wakeIdx = 0;
  let currentRev = 1;

  const hub: HubClient = {
    whatsNext: async () => ({ text: 'ok', orders: [] }),
    getOrder: async () => ({ text: 'ok', workflow: 'wf', run: 'r', order: null, lease: { claimed: false } }),
    heartbeat: async () => ({ text: 'ok', alive: true, leaseTtlMs: 30_000 }),
    release: async () => ({ text: 'ok', released: true }),
    submit: async () => ({ text: 'ok', closed: true }),
    reject: async () => ({ text: 'ok', ok: true }),
    ask: async () => ({ text: 'ok', ok: true }),
    requestApproval: async () => ({ text: 'ok', ok: true, status: 'denied' }),
    answerApproval: async () => ({ text: 'ok', ok: true }),
    listPendingApprovals: async () => ({ text: 'ok', approvals: [] }),
    reportResolution: async () => ({ text: 'ok', workflow: 'wf', run: 'r', step: 's', recorded: true, claimed: true }),
    whoami: async () => ({
      text: 'ok',
      orgId: 'o',
      orgName: 'org',
      actor: { id: 'a', kind: 'agent', role: 'agent', scopes: [] },
      tokenStatus: 'active',
      authMethod: 'token',
    }),
    wake: async () => {
      wakeCalls += 1;
      const step = wakePlan[Math.min(wakeIdx, wakePlan.length - 1)]!;
      wakeIdx += 1;
      if ('error' in step) throw step.error;
      return { text: 'ok', changed: step.changed, cursor: step.cursor };
    },
    presencePing: async () => ({ text: 'ok', ok: true, name: 'host', lastSeen: mono }),
    putFileArtifact: async () => ({ text: 'ok', __file: 'f', hash: 'h', size: 1, contentType: 'text/plain' }),
    postHostEnvelope: async () => {
      envelopeCalls += 1;
      return { ok: true, hostId: 'host-1' };
    },
    getDesiredShifts: async () => {
      desiredCalls += 1;
      return { ok: true, agentId: 'agent-1', revision: currentRev, shifts: [] };
    },
    reportHostState: async (req) => {
      reported.push(req.shifts);
      return { ok: true };
    },
  };

  const envelope: HostEnvelope = {
    hostname: 'test-host',
    platform: process.platform,
    cliVersion: '0.5.72',
    policy: {
      remoteControl: true,
      allowedCrews: ['alpha'],
      installedHarnesses: [],
      allowCommandLane: false,
      defPolicy: 'enforce',
      artifactPolicy: 'enforce',
      permissionModeCeiling: 'auto-safe',
      allowedWorkdirRootsConfigured: true,
      defApprovalMode: 'pinned',
      approvedSignerKeyIds: [],
      pinnedDefDigests: ['a'.repeat(64)],
      allowHubAutoFetch: false,
    },
  };

  const loop = createHostLoop({
    hub,
    envelope,
    discoverObserved: async () => [],
    reconcile: async () => [
      {
        id: 'shift-a',
        observedState: 'running',
        appliedRevision: currentRev,
        activeAgents: 0,
        inFlight: 0,
        updatedAt: new Date(mono).toISOString(),
      },
    ],
    syncRosters: async () => {
      rosterSyncCalls += 1;
    },
    monotonicNow: () => mono,
    random: () => 0, // deterministic jitter = 0
    pollIntervalMs: 5_000,
    fallbackSyncIntervalMs: 60_000,
  });

  // 1. Bootstrap tick: posts envelope, polls wake (changed=true, cursor=1), syncs rosters, fetches desired shifts, reports state.
  await loop.iterate();
  assert.equal(envelopeCalls, 1);
  assert.equal(wakeCalls, 1);
  assert.equal(rosterSyncCalls, 1);
  assert.equal(desiredCalls, 1);
  assert.equal(reported.length, 1);
  assert.equal(loop.getStatusSnapshot().revision, 1);

  // 2. Unchanged wake cursor before 60s fallback: skips roster sync and desired_shifts.
  mono += 5_000;
  await loop.iterate();
  assert.equal(envelopeCalls, 1);
  assert.equal(wakeCalls, 2);
  assert.equal(rosterSyncCalls, 1);
  assert.equal(desiredCalls, 1);

  // 3. Wake cursor change -> immediately refreshes rosters and desired_shifts.
  currentRev = 2;
  mono += 5_000;
  await loop.iterate();
  assert.equal(wakeCalls, 3);
  assert.equal(rosterSyncCalls, 2);
  assert.equal(desiredCalls, 2);
  assert.equal(loop.getStatusSnapshot().revision, 2);

  // 4. HTTP 429 with Retry-After=15s -> sets backoff >= 15s and skips Hub calls during window.
  mono += 5_000;
  await loop.iterate();
  assert.equal(wakeCalls, 4);
  assert.equal(loop.getBackoffMs(), 15_000);

  // During backoff, iterate makes zero Hub calls.
  mono += 10_000;
  await loop.iterate();
  assert.equal(wakeCalls, 4);

  // 5. After backoff expires AND 60s fallback elapsed -> fallback poll fetches desired_shifts even with changed=false.
  mono += 65_000;
  currentRev = 3;
  await loop.iterate();
  assert.equal(wakeCalls, 5);
  assert.equal(desiredCalls, 3);
  assert.equal(loop.getStatusSnapshot().revision, 3);

  // 6. Hub outage retains last known state (revision 3) and backs off without throwing.
  mono += 5_000;
  await loop.iterate();
  assert.equal(wakeCalls, 6);
  assert.equal(loop.getStatusSnapshot().revision, 3);
  assert.ok(loop.getBackoffMs() > 0);
});

test('host reconciler: detects same-revision snapshot policy drift and respawns on boot-invariant changes', async () => {
  const basePolicy = samplePolicy();
  const persisted = new Map<string, ManagedShiftPolicySnapshot>();
  const live = new Map<string, LiveObservedChildShift>();
  const events: string[] = [];

  const makeDeps = (policy: HostPolicy): ReconcilerDeps => ({
    policy,
    baseStateDir: '/tmp/base',
    now: () => 1_700_000_000_000,
    readSnapshot(shiftId) {
      const snap = persisted.get(shiftId);
      return snap !== undefined ? { kind: 'present', snapshot: snap } : { kind: 'missing' };
    },
    writeSnapshot(snap) {
      persisted.set(snap.shiftId, snap);
      events.push(`snapshot:${snap.shiftId}@${snap.revision}`);
      return `/tmp/base/h-policy/${deriveHostShiftId6(snap.shiftId)}.json`;
    },
    async spawnShift(params) {
      events.push(`spawn:${params.shift.id}`);
      const status = makeShiftStatus({
        name: params.shift.name,
        serve_crews: params.shift.crews,
        applied_revision: params.shift.revision,
      });
      const id6 = deriveHostShiftId6(params.shift.id);
      live.set(id6, { id6, stateDir: params.stateDir, socketPath: params.socketPath, status });
      return status;
    },
    async reconfigureShift(socketPath, params) {
      events.push(`reconfigure:${params.revision}`);
      for (const obs of live.values()) {
        if (obs.socketPath === socketPath) {
          const nextCap = params.dispatchCap ?? obs.status.cap;
          const nextMaxAgents = params.maxConcurrentAgents ?? obs.status.agent_ceiling;
          obs.status = {
            ...obs.status,
            serve_crews: params.crews,
            applied_revision: params.revision,
            cap: nextCap,
            agent_ceiling: Math.min(nextMaxAgents, nextCap),
          };
          return obs.status;
        }
      }
      throw new Error('socket not found');
    },
    async drainShift(socketPath, revision) {
      events.push(`drain:${String(revision ?? '')}`);
      for (const obs of live.values()) {
        if (obs.socketPath === socketPath) return { ...obs.status, draining: true };
      }
      throw new Error('socket not found');
    },
    async endShift(socketPath) {
      events.push(`end:${socketPath}`);
      for (const [k, obs] of live.entries()) {
        if (obs.socketPath === socketPath) live.delete(k);
      }
    },
  });

  const shift1: DesiredShift = {
    id: 'shift-a',
    name: 'Alpha',
    desiredState: 'running',
    crews: ['alpha'],
    revision: 1,
  };

  // Initial spawn seeds live + persisted snapshot.
  await reconcileDesiredShifts([shift1], [...live.values()], makeDeps(basePolicy));
  assert.equal(live.size, 1);

  // 1. Same policy + same Hub revision -> strict idempotent no-op (zero writes, zero ops).
  events.splice(0);
  await reconcileDesiredShifts([shift1], [...live.values()], makeDeps(basePolicy));
  assert.equal(events.length, 0);

  // 2. Non-boot policy drift (permissionModeCeiling tightened + digest revoked) at SAME Hub revision ->
  //    rewrites snapshot and calls reconfigure without respawning.
  const tightenedPolicy: HostPolicy = {
    ...basePolicy,
    permissionModeCeiling: 'ask',
    pinnedDigests: { ['b'.repeat(64)]: { steps: '*' } },
  };
  events.splice(0);
  await reconcileDesiredShifts([shift1], [...live.values()], makeDeps(tightenedPolicy));
  assert.deepEqual(events, ['snapshot:shift-a@1', 'reconfigure:1']);
  assert.equal(persisted.get('shift-a')?.policy.permissionModeCeiling, 'ask');
  assert.deepEqual(Object.keys(persisted.get('shift-a')?.policy.pinnedDigests ?? {}), ['b'.repeat(64)]);

  // 3. Offline tightening of policy.maxConcurrentAgents / policy.dispatchCap at SAME Hub revision
  //    (when directive omits caps) triggers live reconfigure, and the next pass is an idempotent no-op.
  const loweredCapsPolicy: HostPolicy = {
    ...tightenedPolicy,
    maxConcurrentAgents: 1,
    dispatchCap: 2,
  };
  events.splice(0);
  await reconcileDesiredShifts([shift1], [...live.values()], makeDeps(loweredCapsPolicy));
  assert.deepEqual(events, ['snapshot:shift-a@1', 'reconfigure:1']);
  const convergedStatus = live.get(deriveHostShiftId6('shift-a'))!.status;
  assert.equal(convergedStatus.cap, 2);
  assert.equal(convergedStatus.agent_ceiling, 1);

  // Subsequent pass with the same tightened caps is an idempotent no-op.
  events.splice(0);
  await reconcileDesiredShifts([shift1], [...live.values()], makeDeps(loweredCapsPolicy));
  assert.equal(events.length, 0);

  // 3b. Same-revision serve_crews drift triggers live reconfigure and restores shift.crews;
  //     subsequent pass (including order-insensitive crew set) is an idempotent no-op.
  const liveEntry = live.get(deriveHostShiftId6('shift-a'))!;
  liveEntry.status = {
    ...liveEntry.status,
    serve_crews: ['alpha', 'rogue-crew'],
  };
  events.splice(0);
  await reconcileDesiredShifts([shift1], [...live.values()], makeDeps(loweredCapsPolicy));
  assert.deepEqual(events, ['snapshot:shift-a@1', 'reconfigure:1']);
  assert.deepEqual(live.get(deriveHostShiftId6('shift-a'))!.status.serve_crews, ['alpha']);

  events.splice(0);
  await reconcileDesiredShifts([shift1], [...live.values()], makeDeps(loweredCapsPolicy));
  assert.equal(events.length, 0);

  // Order-insensitive multi-crew set equality stays idempotent at unchanged revision.
  const twoCrewShift: DesiredShift = {
    ...shift1,
    crews: ['alpha', 'beta'],
    revision: 2,
  };
  const twoCrewPolicy: HostPolicy = {
    ...loweredCapsPolicy,
    allowedCrews: ['alpha', 'beta'],
  };
  await reconcileDesiredShifts([twoCrewShift], [...live.values()], makeDeps(twoCrewPolicy));
  const twoCrewLive = live.get(deriveHostShiftId6('shift-a'))!;
  twoCrewLive.status = {
    ...twoCrewLive.status,
    serve_crews: ['beta', 'alpha'],
  };
  events.splice(0);
  await reconcileDesiredShifts([twoCrewShift], [...live.values()], makeDeps(twoCrewPolicy));
  assert.equal(events.length, 0);

  // Restore shift1 @ revision 1 for the boot-invariant drift assertion below.
  await reconcileDesiredShifts([shift1], [...live.values()], makeDeps(loweredCapsPolicy));

  // 4. Boot-invariant drift (allowedWorkdirRoots narrowed) at SAME Hub revision ->
  //    ends child shift, rewrites snapshot, and respawns.
  const narrowedRootsPolicy: HostPolicy = {
    ...loweredCapsPolicy,
    allowedWorkdirRoots: ['/tmp/work/sub'],
  };
  events.splice(0);
  await reconcileDesiredShifts([shift1], [...live.values()], makeDeps(narrowedRootsPolicy));
  assert.equal(events.length, 3);
  assert.ok(events[0]!.startsWith('end:'));
  assert.equal(events[1], 'snapshot:shift-a@1');
  assert.equal(events[2], 'spawn:shift-a');
  assert.deepEqual(persisted.get('shift-a')?.policy.allowedWorkdirRoots, ['/tmp/work/sub']);

  // 5. Boot-invariant drift (allowCommandLane false -> true -> false) at SAME Hub revision ->
  //    ends child shift, rewrites snapshot, and respawns (never live reconfigure).
  const cmdEnabledPolicy: HostPolicy = {
    ...narrowedRootsPolicy,
    allowCommandLane: true,
  };
  events.splice(0);
  await reconcileDesiredShifts([shift1], [...live.values()], makeDeps(cmdEnabledPolicy));
  assert.equal(events.length, 3);
  assert.ok(events[0]!.startsWith('end:'));
  assert.equal(events[1], 'snapshot:shift-a@1');
  assert.equal(events[2], 'spawn:shift-a');
  assert.equal(persisted.get('shift-a')?.policy.allowCommandLane, true);

  events.splice(0);
  await reconcileDesiredShifts([shift1], [...live.values()], makeDeps(narrowedRootsPolicy));
  assert.equal(events.length, 3);
  assert.ok(events[0]!.startsWith('end:'));
  assert.equal(events[1], 'snapshot:shift-a@1');
  assert.equal(events[2], 'spawn:shift-a');
  assert.equal(persisted.get('shift-a')?.policy.allowCommandLane, false);

  // Confirm buildHostPolicySnapshot shape stays consistent with persisted snapshot.
  assert.deepEqual(
    persisted.get('shift-a'),
    buildHostPolicySnapshot({
      shiftId: 'shift-a',
      revision: 1,
      policy: narrowedRootsPolicy,
      shiftCrews: ['alpha'],
    }),
  );
});

test('host loop: stop aborts in-flight wake cleanly and transient discoverObserved error does not crash loop', async () => {
  let wakeAborted = false;
  let discoverAttempts = 0;
  let mono = 10_000;
  const errs: string[] = [];

  const hub: HubClient = {
    whatsNext: async () => ({ text: 'ok', orders: [] }),
    getOrder: async () => ({ text: 'ok', workflow: 'wf', run: 'r', order: null, lease: { claimed: false } }),
    heartbeat: async () => ({ text: 'ok', alive: true, leaseTtlMs: 30_000 }),
    release: async () => ({ text: 'ok', released: true }),
    submit: async () => ({ text: 'ok', closed: true }),
    reject: async () => ({ text: 'ok', ok: true }),
    ask: async () => ({ text: 'ok', ok: true }),
    requestApproval: async () => ({ text: 'ok', ok: true, status: 'denied' }),
    answerApproval: async () => ({ text: 'ok', ok: true }),
    listPendingApprovals: async () => ({ text: 'ok', approvals: [] }),
    reportResolution: async () => ({ text: 'ok', workflow: 'wf', run: 'r', step: 's', recorded: true, claimed: true }),
    whoami: async () => ({
      text: 'ok',
      orgId: 'o',
      orgName: 'org',
      actor: { id: 'a', kind: 'agent', role: 'agent', scopes: [] },
      tokenStatus: 'active',
      authMethod: 'token',
    }),
    wake: async (_cursor, signal) => {
      if (discoverAttempts === 0) {
        return { text: 'ok', changed: true, cursor: 1 };
      }
      return await new Promise((_resolve, reject) => {
        signal?.addEventListener(
          'abort',
          () => {
            wakeAborted = true;
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
          },
          { once: true },
        );
      });
    },
    presencePing: async () => ({ text: 'ok', ok: true, name: 'host', lastSeen: mono }),
    putFileArtifact: async () => ({ text: 'ok', __file: 'f', hash: 'h', size: 1, contentType: 'text/plain' }),
    postHostEnvelope: async () => ({ ok: true }),
    getDesiredShifts: async () => ({ ok: true, agentId: 'a', revision: 1, shifts: [] }),
    reportHostState: async () => ({ ok: true }),
  };

  const envelope: HostEnvelope = {
    hostname: 'test-host',
    platform: process.platform,
    cliVersion: '0.5.72',
    policy: {
      remoteControl: true,
      allowedCrews: ['alpha'],
      installedHarnesses: [],
      allowCommandLane: false,
      defPolicy: 'enforce',
      artifactPolicy: 'enforce',
      permissionModeCeiling: 'auto-safe',
      allowedWorkdirRootsConfigured: true,
      defApprovalMode: 'pinned',
      approvedSignerKeyIds: [],
      pinnedDefDigests: ['a'.repeat(64)],
      allowHubAutoFetch: false,
    },
  };

  const loop = createHostLoop({
    hub,
    envelope,
    discoverObserved: async () => {
      discoverAttempts += 1;
      if (discoverAttempts === 1) throw new Error('transient ENOENT race');
      return [];
    },
    reconcile: async () => [],
    monotonicNow: () => mono,
    pollIntervalMs: 50,
    err: (line) => errs.push(line),
  });

  // 1. Transient error from discoverObserved() is caught, logged, and backs off instead of crashing.
  await loop.iterate();
  assert.equal(discoverAttempts, 1);
  assert.ok(loop.getBackoffMs() > 0);
  assert.ok(errs.some((l) => l.includes('discoverObserved')));

  // 2. Stopping while GET /api/wake is long-polling aborts the wake request and exits run() cleanly with 0.
  mono += 10_000;
  const runPromise = loop.run();
  await new Promise<void>((r) => setTimeout(r, 20));
  loop.stop();
  const code = await runPromise;
  assert.equal(code, 0);
  assert.equal(wakeAborted, true);
});

test('host loop: stalled Hub calls time out under hubCallTimeoutMs into backoff instead of hanging', async () => {
  let mono = 10_000;
  let wakeTimedOutSignal = false;
  let desiredTimedOutSignal = false;
  let phase: 'wake-hang' | 'desired-hang' = 'wake-hang';
  const errs: string[] = [];

  const hub: HubClient = {
    whatsNext: async () => ({ text: 'ok', orders: [] }),
    getOrder: async () => ({ text: 'ok', workflow: 'wf', run: 'r', order: null, lease: { claimed: false } }),
    heartbeat: async () => ({ text: 'ok', alive: true, leaseTtlMs: 30_000 }),
    release: async () => ({ text: 'ok', released: true }),
    submit: async () => ({ text: 'ok', closed: true }),
    reject: async () => ({ text: 'ok', ok: true }),
    ask: async () => ({ text: 'ok', ok: true }),
    requestApproval: async () => ({ text: 'ok', ok: true, status: 'denied' }),
    answerApproval: async () => ({ text: 'ok', ok: true }),
    listPendingApprovals: async () => ({ text: 'ok', approvals: [] }),
    reportResolution: async () => ({ text: 'ok', workflow: 'wf', run: 'r', step: 's', recorded: true, claimed: true }),
    whoami: async () => ({
      text: 'ok',
      orgId: 'o',
      orgName: 'org',
      actor: { id: 'a', kind: 'agent', role: 'agent', scopes: [] },
      tokenStatus: 'active',
      authMethod: 'token',
    }),
    wake: async (_cursor, signal) => {
      if (phase === 'wake-hang') {
        signal?.addEventListener('abort', () => {
          wakeTimedOutSignal = true;
        }, { once: true });
        return await new Promise(() => {}); // deliberately never settles
      }
      return { text: 'ok', changed: true, cursor: 1 };
    },
    presencePing: async () => ({ text: 'ok', ok: true, name: 'host', lastSeen: mono }),
    putFileArtifact: async () => ({ text: 'ok', __file: 'f', hash: 'h', size: 1, contentType: 'text/plain' }),
    postHostEnvelope: async () => ({ ok: true }),
    getDesiredShifts: async (signal) => {
      signal?.addEventListener('abort', () => {
        desiredTimedOutSignal = true;
      }, { once: true });
      return await new Promise(() => {}); // deliberately never settles
    },
    reportHostState: async () => ({ ok: true }),
  };

  const envelope: HostEnvelope = {
    hostname: 'test-host',
    platform: process.platform,
    cliVersion: '0.5.72',
    policy: {
      remoteControl: true,
      allowedCrews: ['alpha'],
      installedHarnesses: [],
      allowCommandLane: false,
      defPolicy: 'enforce',
      artifactPolicy: 'enforce',
      permissionModeCeiling: 'auto-safe',
      allowedWorkdirRootsConfigured: true,
      defApprovalMode: 'pinned',
      approvedSignerKeyIds: [],
      pinnedDefDigests: ['a'.repeat(64)],
      allowHubAutoFetch: false,
    },
  };

  const loop = createHostLoop({
    hub,
    envelope,
    discoverObserved: async () => [],
    reconcile: async () => [],
    monotonicNow: () => mono,
    hubCallTimeoutMs: 40,
    pollIntervalMs: 20,
    err: (line) => errs.push(line),
  });

  // 1. Hung wake() settles via hubCallTimeoutMs, aborts its signal, and enters transient backoff.
  await loop.iterate();
  assert.equal(wakeTimedOutSignal, true);
  assert.ok(loop.getBackoffMs() > 0);
  assert.ok(errs.some((l) => l.includes('host wake timed out after 40ms')));

  // 2. Hung getDesiredShifts() settles via hubCallTimeoutMs, aborts its signal, and enters transient backoff.
  phase = 'desired-hang';
  mono += 60_000;
  await loop.iterate();
  assert.equal(desiredTimedOutSignal, true);
  assert.ok(loop.getBackoffMs() > 0);
  assert.ok(errs.some((l) => l.includes('host getDesiredShifts timed out after 40ms')));
});

test('host loop: unrelated wake cursor bumps throttle roster sync and full reconciliation until desired shifts change or fallback elapses', async () => {
  let mono = 10_000;
  let wakeCursor = 1;
  let currentRev = 1;
  let currentShifts: unknown[] = [
    { id: 'shift-a', name: 'A', desiredState: 'running', crews: ['alpha'], revision: 1 },
  ];
  let wakeCalls = 0;
  let desiredCalls = 0;
  let rosterSyncCalls = 0;
  let discoverCalls = 0;
  let reconcileCalls = 0;
  let reportCalls = 0;

  const hub: HubClient = {
    whatsNext: async () => ({ text: 'ok', orders: [] }),
    getOrder: async () => ({ text: 'ok', workflow: 'wf', run: 'r', order: null, lease: { claimed: false } }),
    heartbeat: async () => ({ text: 'ok', alive: true, leaseTtlMs: 30_000 }),
    release: async () => ({ text: 'ok', released: true }),
    submit: async () => ({ text: 'ok', closed: true }),
    reject: async () => ({ text: 'ok', ok: true }),
    ask: async () => ({ text: 'ok', ok: true }),
    requestApproval: async () => ({ text: 'ok', ok: true, status: 'denied' }),
    answerApproval: async () => ({ text: 'ok', ok: true }),
    listPendingApprovals: async () => ({ text: 'ok', approvals: [] }),
    reportResolution: async () => ({ text: 'ok', workflow: 'wf', run: 'r', step: 's', recorded: true, claimed: true }),
    whoami: async () => ({
      text: 'ok',
      orgId: 'o',
      orgName: 'org',
      actor: { id: 'a', kind: 'agent', role: 'agent', scopes: [] },
      tokenStatus: 'active',
      authMethod: 'token',
    }),
    wake: async (since) => {
      wakeCalls += 1;
      const changed = since === undefined || since !== wakeCursor;
      return { text: 'ok', changed, cursor: wakeCursor };
    },
    presencePing: async () => ({ text: 'ok', ok: true, name: 'host', lastSeen: mono }),
    putFileArtifact: async () => ({ text: 'ok', __file: 'f', hash: 'h', size: 1, contentType: 'text/plain' }),
    postHostEnvelope: async () => ({ ok: true }),
    getDesiredShifts: async () => {
      desiredCalls += 1;
      return { ok: true, agentId: 'agent-1', revision: currentRev, shifts: currentShifts as never };
    },
    reportHostState: async () => {
      reportCalls += 1;
      return { ok: true };
    },
  };

  const envelope: HostEnvelope = {
    hostname: 'test-host',
    platform: process.platform,
    cliVersion: '0.5.76',
    policy: {
      remoteControl: true,
      allowedCrews: ['alpha'],
      installedHarnesses: [],
      allowCommandLane: false,
      defPolicy: 'enforce',
      artifactPolicy: 'enforce',
      permissionModeCeiling: 'auto-safe',
      allowedWorkdirRootsConfigured: true,
      defApprovalMode: 'pinned',
      approvedSignerKeyIds: [],
      pinnedDefDigests: ['a'.repeat(64)],
      allowHubAutoFetch: false,
    },
  };

  const loop = createHostLoop({
    hub,
    envelope,
    discoverObserved: async () => {
      discoverCalls += 1;
      return [];
    },
    reconcile: async () => {
      reconcileCalls += 1;
      return [
        {
          id: 'shift-a',
          observedState: 'running',
          appliedRevision: currentRev,
          activeAgents: 0,
          inFlight: 0,
          updatedAt: new Date(mono).toISOString(),
        },
      ];
    },
    syncRosters: async () => {
      rosterSyncCalls += 1;
    },
    monotonicNow: () => mono,
    random: () => 0,
    pollIntervalMs: 5_000,
    fallbackSyncIntervalMs: 60_000,
  });

  // 1. Bootstrap syncs everything once.
  await loop.iterate();
  assert.equal(wakeCalls, 1);
  assert.equal(desiredCalls, 1);
  assert.equal(rosterSyncCalls, 1);
  assert.equal(discoverCalls, 1);
  assert.equal(reconcileCalls, 1);
  assert.equal(reportCalls, 1);

  // 2. Five consecutive workflow cursor bumps with UNCHANGED desired shifts skip roster sync,
  //    local discovery, reconciliation, and reportHostState.
  for (let i = 0; i < 5; i += 1) {
    wakeCursor += 1;
    mono += 5_000;
    await loop.iterate();
  }
  assert.equal(wakeCalls, 6);
  assert.equal(desiredCalls, 6);
  assert.equal(rosterSyncCalls, 1, 'unrelated workflow cursor bumps must not re-sync rosters');
  assert.equal(discoverCalls, 1, 'unrelated workflow cursor bumps must not re-run discoverObserved');
  assert.equal(reconcileCalls, 1, 'unrelated workflow cursor bumps must not re-run reconcile');
  assert.equal(reportCalls, 1, 'unrelated workflow cursor bumps must not re-post reportHostState');

  // 3. Real dashboard stop/reconfigure command (revision bump) reacts immediately on the very next poll.
  wakeCursor += 1;
  currentRev = 2;
  currentShifts = [
    { id: 'shift-a', name: 'A', desiredState: 'stopped', crews: ['alpha'], revision: 2 },
  ];
  mono += 5_000;
  await loop.iterate();
  assert.equal(rosterSyncCalls, 2);
  assert.equal(discoverCalls, 2);
  assert.equal(reconcileCalls, 2);
  assert.equal(reportCalls, 2);
  assert.equal(loop.getStatusSnapshot().revision, 2);

  // 4. After 60s fallback interval with unchanged wake & desired shifts, periodic health sync still runs.
  mono += 60_000;
  await loop.iterate();
  assert.equal(rosterSyncCalls, 3);
  assert.equal(discoverCalls, 3);
  assert.equal(reconcileCalls, 3);
  assert.equal(reportCalls, 3);
});

test('host loop: applies positive poll jitter and preserves 429 exponential backoff across downstream failures', async () => {
  let mono = 10_000;
  let desiredAttempts = 0;
  const sleeps: number[] = [];

  const hub: HubClient = {
    whatsNext: async () => ({ text: 'ok', orders: [] }),
    getOrder: async () => ({ text: 'ok', workflow: 'wf', run: 'r', order: null, lease: { claimed: false } }),
    heartbeat: async () => ({ text: 'ok', alive: true, leaseTtlMs: 30_000 }),
    release: async () => ({ text: 'ok', released: true }),
    submit: async () => ({ text: 'ok', closed: true }),
    reject: async () => ({ text: 'ok', ok: true }),
    ask: async () => ({ text: 'ok', ok: true }),
    requestApproval: async () => ({ text: 'ok', ok: true, status: 'denied' }),
    answerApproval: async () => ({ text: 'ok', ok: true }),
    listPendingApprovals: async () => ({ text: 'ok', approvals: [] }),
    reportResolution: async () => ({ text: 'ok', workflow: 'wf', run: 'r', step: 's', recorded: true, claimed: true }),
    whoami: async () => ({
      text: 'ok',
      orgId: 'o',
      orgName: 'org',
      actor: { id: 'a', kind: 'agent', role: 'agent', scopes: [] },
      tokenStatus: 'active',
      authMethod: 'token',
    }),
    wake: async () => ({ text: 'ok', changed: true, cursor: 1 }),
    presencePing: async () => ({ text: 'ok', ok: true, name: 'host', lastSeen: mono }),
    putFileArtifact: async () => ({ text: 'ok', __file: 'f', hash: 'h', size: 1, contentType: 'text/plain' }),
    postHostEnvelope: async () => ({ ok: true }),
    getDesiredShifts: async () => {
      desiredAttempts += 1;
      if (desiredAttempts <= 2) {
        throw new HubError(429, 'rate limited', 'rate_limited');
      }
      return { ok: true, agentId: 'agent-1', revision: 1, shifts: [] };
    },
    reportHostState: async () => ({ ok: true }),
  };

  const envelope: HostEnvelope = {
    hostname: 'test-host',
    platform: process.platform,
    cliVersion: '0.5.76',
    policy: {
      remoteControl: true,
      allowedCrews: ['alpha'],
      installedHarnesses: [],
      allowCommandLane: false,
      defPolicy: 'enforce',
      artifactPolicy: 'enforce',
      permissionModeCeiling: 'auto-safe',
      allowedWorkdirRootsConfigured: true,
      defApprovalMode: 'pinned',
      approvedSignerKeyIds: [],
      pinnedDefDigests: ['a'.repeat(64)],
      allowHubAutoFetch: false,
    },
  };

  const loop = createHostLoop({
    hub,
    envelope,
    discoverObserved: async () => [],
    reconcile: async () => [],
    monotonicNow: () => mono,
    random: () => 0.5, // deterministic half-jitter
    pollIntervalMs: 5_000,
    fallbackSyncIntervalMs: 60_000,
    sleep: async (ms) => {
      sleeps.push(ms);
      mono += ms;
      if (sleeps.length >= 3) loop.stop();
    },
  });

  const code = await loop.run();
  assert.equal(code, 0);
  // Attempt 1 (getDesiredShifts 429, no Retry-After): base = max(2_000, 5_000*2) = 10_000 + 0.5 * 2_000 = 11_000.
  assert.equal(sleeps[0], 11_000);
  // Attempt 2 (wake succeeded, getDesiredShifts 429 again): streak stays 2 (NOT reset by wake!) -> 20_000 + 0.5 * 4_000 = 22_000.
  assert.equal(sleeps[1], 22_000);
  // Attempt 3 (clean iteration): streak resets, normal jittered poll = 5_000 + 0.5 * 1_000 = 5_500.
  assert.equal(sleeps[2], 5_500);
});

test('host validator and reconciler thread optional scopes through validation, drift detection, snapshot, and reconfigure', async () => {
  const policy = samplePolicy();
  const makeDesired = (overrides: Partial<DesiredShift> = {}): DesiredShift => ({
    id: 'shift-a',
    name: 'shift-a',
    desiredState: 'running',
    crews: ['alpha'],
    revision: 1,
    ...overrides,
  });

  // Accepts both `scopes` and `serveScopes`, trims/dedupes/sorts canonically, and rejects invalid shapes.
  const okScopes = validateDesiredShift(policy, makeDesired({ scopes: [' repo-b ', 'repo-a', 'repo-b'] }));
  assert.equal(okScopes.ok, true);
  if (okScopes.ok) assert.deepEqual(okScopes.shift.scopes, ['repo-a', 'repo-b']);

  const okServeScopes = validateDesiredShift(policy, makeDesired({ serveScopes: ['repo-x'] }));
  assert.equal(okServeScopes.ok, true);
  if (okServeScopes.ok) assert.deepEqual(okServeScopes.shift.scopes, ['repo-x']);

  assert.equal(validateDesiredShift(policy, makeDesired({ scopes: ['repo-a'], serveScopes: ['repo-b'] })).ok, false);
  for (const bad of [[''], ['-leading-dash'], ['line\nbreak'], ['ctrl\x07char'], ['x'.repeat(201)]]) {
    assert.equal(validateDesiredShift(policy, makeDesired({ scopes: bad })).ok, false);
  }

  // HostPolicy.allowedScopes ceiling denies unfiltered shifts and out-of-policy scopes.
  const scopedPolicy: HostPolicy = { ...policy, allowedScopes: ['repo-a', 'repo-b'] };
  assert.equal(validateDesiredShift(scopedPolicy, makeDesired({})).ok, false);
  assert.equal(validateDesiredShift(scopedPolicy, makeDesired({ scopes: ['repo-c'] })).ok, false);
  assert.equal(validateDesiredShift(scopedPolicy, makeDesired({ scopes: ['repo-a'] })).ok, true);
  assert.throws(
    () => buildHostPolicySnapshot({ shiftId: 'shift-a', revision: 1, policy: scopedPolicy, shiftCrews: ['alpha'] }),
    /cannot omit scopes/,
  );
  assert.throws(
    () =>
      buildHostPolicySnapshot({
        shiftId: 'shift-a',
        revision: 1,
        policy: scopedPolicy,
        shiftCrews: ['alpha'],
        shiftScopes: ['repo-c'],
      }),
    /not in host policy allowedScopes/,
  );

  // Reconciler spawns with scopes, persists shiftScopes in snapshot, narrows live, and restarts cleanly on widen/clear.
  const spawnedShifts: DesiredShift[] = [];
  const reconfigCalls: Array<{ revision: number; crews: string[]; scopes?: string[] }> = [];
  const endedSockets: string[] = [];
  const persisted = new Map<string, ManagedShiftPolicySnapshot>();
  const live = new Map<string, LiveObservedChildShift>();

  const deps: ReconcilerDeps = {
    policy,
    baseStateDir: '/tmp/base',
    readSnapshot: (shiftId) => {
      const snap = persisted.get(shiftId);
      return snap === undefined ? { kind: 'missing' } : { kind: 'present', snapshot: snap };
    },
    writeSnapshot: (snap) => {
      persisted.set(snap.shiftId, snap);
      return `/tmp/base/h-policy/${deriveHostShiftId6(snap.shiftId)}.json`;
    },
    spawnShift: async (params) => {
      spawnedShifts.push(params.shift);
      const id6 = deriveHostShiftId6(params.shift.id);
      const status = makeShiftStatus({
        name: params.shift.name,
        serve_crews: params.shift.crews,
        ...(params.shift.scopes !== undefined ? { serve_scopes: params.shift.scopes } : {}),
        applied_revision: params.shift.revision,
      });
      live.set(id6, { id6, stateDir: params.stateDir, socketPath: params.socketPath, status });
      return status;
    },
    reconfigureShift: async (socketPath, params) => {
      reconfigCalls.push({ revision: params.revision, crews: params.crews, ...(params.scopes !== undefined ? { scopes: params.scopes } : {}) });
      for (const entry of live.values()) {
        if (entry.socketPath === socketPath) {
          entry.status = {
            ...entry.status,
            serve_crews: params.crews,
            ...(params.scopes !== undefined && params.scopes.length > 0
              ? { serve_scopes: params.scopes }
              : { serve_scopes: undefined }),
            applied_revision: params.revision,
          };
          return entry.status;
        }
      }
      throw new Error('missing');
    },
    drainShift: async () => makeShiftStatus({ draining: true }),
    endShift: async (socketPath) => {
      endedSockets.push(socketPath);
    },
  };

  const s1 = makeDesired({ scopes: ['repo-b', 'repo-a'] });
  await reconcileDesiredShifts([s1], [], deps);
  assert.equal(spawnedShifts.length, 1);
  assert.deepEqual(spawnedShifts[0]!.scopes, ['repo-a', 'repo-b']);
  assert.deepEqual(persisted.get('shift-a')?.policy.shiftScopes, ['repo-a', 'repo-b']);

  // Canonical order-insensitivity: ['repo-a', 'repo-b'] vs ['repo-b', 'repo-a'] is an idempotent no-op.
  await reconcileDesiredShifts([makeDesired({ scopes: ['repo-a', 'repo-b'] })], [...live.values()], deps);
  assert.equal(reconfigCalls.length, 0);
  assert.equal(endedSockets.length, 0);

  // Strict scope narrowing at same revision triggers live reconfigure + updated snapshot (no restart).
  const s1Narrowed = makeDesired({ scopes: ['repo-a'] });
  await reconcileDesiredShifts([s1Narrowed], [...live.values()], deps);
  assert.deepEqual(reconfigCalls, [{ revision: 1, crews: ['alpha'], scopes: ['repo-a'] }]);
  assert.equal(endedSockets.length, 0);
  assert.deepEqual(persisted.get('shift-a')?.policy.shiftScopes, ['repo-a']);

  // Widening scopes beyond sealed shiftScopes requires a clean restart (end + snapshot + respawn), never live widen!
  const s1Widened = makeDesired({ scopes: ['repo-a', 'repo-b'], revision: 2 });
  await reconcileDesiredShifts([s1Widened], [...live.values()], deps);
  assert.equal(reconfigCalls.length, 1, 'widening must NOT use live reconfigure');
  assert.equal(endedSockets.length, 1);
  assert.equal(spawnedShifts.length, 2);
  assert.deepEqual(persisted.get('shift-a')?.policy.shiftScopes, ['repo-a', 'repo-b']);

  // Clearing scopes back to unfiltered ALSO requires a clean restart (end + snapshot + respawn)!
  const s1Unfiltered = makeDesired({ revision: 3 });
  await reconcileDesiredShifts([s1Unfiltered], [...live.values()], deps);
  assert.equal(reconfigCalls.length, 1, 'clearing scopes must NOT use live reconfigure');
  assert.equal(endedSockets.length, 2);
  assert.equal(spawnedShifts.length, 3);
  assert.equal(persisted.get('shift-a')?.policy.shiftScopes, undefined);

  // buildManagedShiftSpawnArgs passes safe `--scope=<scope>` flags in canonical sorted order.
  const spawnArgs = buildManagedShiftSpawnArgs(
    '/bin/owenloop',
    {
      shift: makeDesired({ scopes: ['repo-b', 'repo-a'] }),
      stateDir: '/tmp/base/h/abc123',
      socketPath: '/tmp/base/h/abc123/shift.sock',
      snapshotPath: '/tmp/base/h-policy/abc123.json',
      effectiveDispatchCap: 4,
      effectiveMaxConcurrentAgents: 2,
    },
    { origin: 'https://hub.example', account: 'default' },
  );
  assert.deepEqual(spawnArgs, [
    '/bin/owenloop',
    'shift',
    'start',
    'alpha',
    '--state-dir',
    '/tmp/base/h/abc123',
    '--name=shift-a',
    '--origin',
    'https://hub.example',
    '--as',
    'default',
    '--scope=repo-a',
    '--scope=repo-b',
    '--cap',
    '4',
    '--max-agents',
    '2',
  ]);
});

test('host reconciler: allowCommandLane true with execReserve on equal caps converges idempotently without reconfigure loop', async () => {
  const basePolicy: HostPolicy = {
    ...samplePolicy(),
    allowCommandLane: true,
    maxConcurrentAgents: 4,
    dispatchCap: 4,
  };
  const live = new Map<string, LiveObservedChildShift>();
  const persisted = new Map<string, ManagedShiftPolicySnapshot>();
  const events: string[] = [];

  const computeCeiling = (cap: number, maxAgents: number, execReserve: number): number => {
    const effReserve = Math.min(execReserve, Math.max(0, cap - 1));
    return Math.max(0, Math.min(maxAgents, cap - effReserve));
  };

  const makeDeps = (policy: HostPolicy): ReconcilerDeps => ({
    policy,
    baseStateDir: '/tmp/base',
    now: () => 1_700_000_000_000,
    readSnapshot(shiftId) {
      const snap = persisted.get(shiftId);
      return snap === undefined ? { kind: 'missing' } : { kind: 'present', snapshot: snap };
    },
    writeSnapshot(snap) {
      persisted.set(snap.shiftId, snap);
      events.push(`snapshot:${snap.shiftId}@${snap.revision}`);
      return `/tmp/base/h-policy/${deriveHostShiftId6(snap.shiftId)}.json`;
    },
    async spawnShift(params) {
      events.push(`spawn:${params.shift.id}`);
      const cap = params.effectiveDispatchCap ?? 4;
      const maxAgents = params.effectiveMaxConcurrentAgents ?? 4;
      const execReserve = policy.allowCommandLane ? 1 : 0;
      const status = makeShiftStatus({
        name: params.shift.name,
        serve_crews: params.shift.crews,
        applied_revision: params.shift.revision,
        cap,
        free: cap,
        agent_ceiling: computeCeiling(cap, maxAgents, execReserve),
        max_concurrent_agents: maxAgents,
        exec_reserve: execReserve,
      });
      const id6 = deriveHostShiftId6(params.shift.id);
      live.set(id6, { id6, stateDir: params.stateDir, socketPath: params.socketPath, status });
      return status;
    },
    async reconfigureShift(socketPath, params) {
      events.push(`reconfigure:${params.revision}`);
      for (const obs of live.values()) {
        if (obs.socketPath === socketPath) {
          const nextCap = params.dispatchCap ?? obs.status.cap;
          const nextMaxAgents =
            params.maxConcurrentAgents ?? obs.status.max_concurrent_agents ?? obs.status.agent_ceiling;
          const nextReserve = obs.status.exec_reserve ?? (policy.allowCommandLane ? 1 : 0);
          obs.status = {
            ...obs.status,
            serve_crews: params.crews,
            applied_revision: params.revision,
            cap: nextCap,
            free: nextCap,
            agent_ceiling: computeCeiling(nextCap, nextMaxAgents, nextReserve),
            max_concurrent_agents: nextMaxAgents,
            exec_reserve: nextReserve,
          };
          return obs.status;
        }
      }
      throw new Error('socket not found');
    },
    async drainShift(socketPath, revision) {
      events.push(`drain:${String(revision ?? '')}`);
      for (const obs of live.values()) {
        if (obs.socketPath === socketPath) return { ...obs.status, draining: true };
      }
      throw new Error('socket not found');
    },
    async endShift(socketPath) {
      events.push(`end:${socketPath}`);
      for (const [k, obs] of live.entries()) {
        if (obs.socketPath === socketPath) live.delete(k);
      }
    },
  });

  const shift1: DesiredShift = {
    id: 'shift-cmd-1',
    name: 'CmdAlpha',
    desiredState: 'running',
    crews: ['alpha'],
    revision: 1,
  };
  const id6 = deriveHostShiftId6('shift-cmd-1');

  // 1. Initial spawn with equal 4/4 caps and allowCommandLane: true -> agent_ceiling=3, max_concurrent_agents=4, exec_reserve=1.
  await reconcileDesiredShifts([shift1], [...live.values()], makeDeps(basePolicy));
  assert.deepEqual(events, ['snapshot:shift-cmd-1@1', 'spawn:shift-cmd-1']);
  const spawned = live.get(id6)!.status;
  assert.equal(spawned.cap, 4);
  assert.equal(spawned.agent_ceiling, 3);
  assert.equal(spawned.max_concurrent_agents, 4);
  assert.equal(spawned.exec_reserve, 1);

  // 2. Repeat reconcile pass must converge idempotently (zero snapshot writes, zero reconfigure calls).
  events.splice(0);
  await reconcileDesiredShifts([shift1], [...live.values()], makeDeps(basePolicy));
  assert.deepEqual(events, []);

  // 3. Fallback when max_concurrent_agents is omitted but exec_reserve is present ({ cap: 4, agent_ceiling: 3, exec_reserve: 1 }):
  //    also converges idempotently without reconfiguring.
  const entry = live.get(id6)!;
  const { max_concurrent_agents: _omittedMax, ...execReserveOnlyStatus } = entry.status;
  entry.status = execReserveOnlyStatus;
  events.splice(0);
  await reconcileDesiredShifts([shift1], [...live.values()], makeDeps(basePolicy));
  assert.deepEqual(events, []);

  // 4. Genuine maxConcurrentAgents drift (4 -> 2) is detected on the exec_reserve-only status too,
  //    reconfigures cleanly, and converges on the next pass.
  const loweredMaxAgentsPolicy: HostPolicy = {
    ...basePolicy,
    maxConcurrentAgents: 2,
  };
  events.splice(0);
  await reconcileDesiredShifts([shift1], [...live.values()], makeDeps(loweredMaxAgentsPolicy));
  assert.deepEqual(events, ['snapshot:shift-cmd-1@1', 'reconfigure:1']);
  assert.equal(live.get(id6)!.status.cap, 4);
  assert.equal(live.get(id6)!.status.agent_ceiling, 2);
  assert.equal(live.get(id6)!.status.max_concurrent_agents, 2);

  events.splice(0);
  await reconcileDesiredShifts([shift1], [...live.values()], makeDeps(loweredMaxAgentsPolicy));
  assert.deepEqual(events, []);

  // 5. Genuine maxConcurrentAgents drift (2 -> 4) with max_concurrent_agents present also triggers reconfigure
  //    and converges back to cap=4, agent_ceiling=3, max_concurrent_agents=4.
  events.splice(0);
  await reconcileDesiredShifts([shift1], [...live.values()], makeDeps(basePolicy));
  assert.deepEqual(events, ['snapshot:shift-cmd-1@1', 'reconfigure:1']);
  assert.equal(live.get(id6)!.status.agent_ceiling, 3);
  assert.equal(live.get(id6)!.status.max_concurrent_agents, 4);

  events.splice(0);
  await reconcileDesiredShifts([shift1], [...live.values()], makeDeps(basePolicy));
  assert.deepEqual(events, []);

  // 6. Legacy ShiftStatus omitting both max_concurrent_agents and exec_reserve preserves fallback math.
  const legacyPolicy: HostPolicy = {
    ...basePolicy,
    maxConcurrentAgents: 2,
    dispatchCap: 3,
  };
  await reconcileDesiredShifts([shift1], [...live.values()], makeDeps(legacyPolicy));
  const { max_concurrent_agents: _m, exec_reserve: _r, ...legacyStatus } = live.get(id6)!.status;
  live.get(id6)!.status = legacyStatus;
  events.splice(0);
  await reconcileDesiredShifts([shift1], [...live.values()], makeDeps(legacyPolicy));
  assert.deepEqual(events, []);

  const legacyDriftedPolicy: HostPolicy = { ...legacyPolicy, maxConcurrentAgents: 1 };
  events.splice(0);
  await reconcileDesiredShifts([shift1], [...live.values()], makeDeps(legacyDriftedPolicy));
  assert.deepEqual(events, ['snapshot:shift-cmd-1@1', 'reconfigure:1']);
});

function writeMode600(filePath: string, content: string): void {
  mkdirSync(join(filePath, '..'), { recursive: true, mode: 0o700 });
  chmodSync(join(filePath, '..'), 0o700);
  writeFileSync(filePath, content, { mode: 0o600 });
  chmodSync(filePath, 0o600);
}

function makeMockChild(pid: number | undefined): ChildProcess & EventEmitter {
  const emitter = new EventEmitter() as ChildProcess & EventEmitter;
  Object.defineProperty(emitter, 'pid', { value: pid, configurable: true });
  emitter.unref = () => emitter;
  return emitter;
}

test('discoverObservedHostShifts distinguishes absent sockets from transient/persistent unreachable shifts', async () => {
  const tmpBase = mkdtempSync(join(tmpdir(), 'ol-disc-'));
  try {
    const hRoot = join(tmpBase, 'h');
    const dirMissing = join(hRoot, '000001');
    const dirAbsent = join(hRoot, '000002');
    const dirRetryOk = join(hRoot, '000003');
    const dirTimedOut = join(hRoot, '000004');
    const dirPrematureClose = join(hRoot, '000005');
    const dirAbsentOnRetry = join(hRoot, '000006');
    for (const d of [dirMissing, dirAbsent, dirRetryOk, dirTimedOut, dirPrematureClose, dirAbsentOnRetry]) {
      mkdirSync(d, { recursive: true });
    }
    // Create placeholder shift.sock files for every directory except dirMissing.
    for (const d of [dirAbsent, dirRetryOk, dirTimedOut, dirPrematureClose, dirAbsentOnRetry]) {
      writeFileSync(shiftSocketPath(d), '');
    }

    const attempts = new Map<string, number>();
    const fakeRequest = async (socketPath: string): Promise<ShiftResponse> => {
      const n = (attempts.get(socketPath) ?? 0) + 1;
      attempts.set(socketPath, n);

      if (socketPath === shiftSocketPath(dirAbsent)) {
        throw new ShiftClientError('no shift daemon', { absent: true, code: 'ECONNREFUSED' });
      }
      if (socketPath === shiftSocketPath(dirRetryOk)) {
        if (n === 1) {
          throw new ShiftClientError('timed out after 2000ms', { absent: false, code: 'ETIMEDOUT' });
        }
        return makeShiftStatus({ name: 'recovered-shift', pid: 41001 });
      }
      if (socketPath === shiftSocketPath(dirTimedOut)) {
        throw new ShiftClientError('timed out after 2000ms', { absent: false, code: 'ETIMEDOUT' });
      }
      if (socketPath === shiftSocketPath(dirPrematureClose)) {
        throw new ShiftClientError('shift daemon closed the connection before replying');
      }
      if (socketPath === shiftSocketPath(dirAbsentOnRetry)) {
        if (n === 1) {
          throw new ShiftClientError('timed out after 2000ms', { absent: false, code: 'ETIMEDOUT' });
        }
        throw new ShiftClientError('no shift daemon', { absent: true, code: 'ENOENT' });
      }
      throw new Error(`unexpected probe for ${socketPath}`);
    };

    const observed = await discoverObservedHostShifts(tmpBase, 500, {
      request: fakeRequest as typeof import('../src/shift/client.ts').requestShift,
      retryDelayMs: 0,
    });

    // Missing socket was never probed; absent socket was not retried; retry-ok and unreachable retried once.
    assert.equal(attempts.get(shiftSocketPath(dirMissing)), undefined);
    assert.equal(attempts.get(shiftSocketPath(dirAbsent)), 1);
    assert.equal(attempts.get(shiftSocketPath(dirRetryOk)), 2);
    assert.equal(attempts.get(shiftSocketPath(dirTimedOut)), 2);
    assert.equal(attempts.get(shiftSocketPath(dirPrematureClose)), 2);
    assert.equal(attempts.get(shiftSocketPath(dirAbsentOnRetry)), 2);

    assert.deepEqual(
      observed.map((o) => o.id6),
      ['000003', '000004', '000005'],
    );
    const liveOk = observed[0]!;
    assert.equal(isObservedShiftUnreachable(liveOk), false);
    if (!isObservedShiftUnreachable(liveOk)) {
      assert.equal(liveOk.status.name, 'recovered-shift');
      assert.equal(liveOk.status.pid, 41001);
    }
    const timedOutObs = observed[1]!;
    assert.equal(isObservedShiftUnreachable(timedOutObs), true);
    if (isObservedShiftUnreachable(timedOutObs)) {
      assert.match(timedOutObs.error, /timed out/i);
    }
    const closedObs = observed[2]!;
    assert.equal(isObservedShiftUnreachable(closedObs), true);
    if (isObservedShiftUnreachable(closedObs)) {
      assert.match(closedObs.error, /closed the connection/i);
    }
  } finally {
    rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('reconcileDesiredShifts does not overwrite policy/token files or spawn duplicate when shift is unreachable', async () => {
  const tmpBase = mkdtempSync(join(tmpdir(), 'ol-unreach-'));
  try {
    const policy = samplePolicy();
    const shiftId = 'shift-busy-1';
    const id6 = deriveHostShiftId6(shiftId);
    const stateDir = hostShiftDir(tmpBase, shiftId);
    const socketPath = shiftSocketPath(stateDir);
    const policySnapPath = join(tmpBase, 'h-policy', `${id6}.json`);
    const tokenPath = join(tmpBase, 'h-control', `${id6}.token`);
    const initialPolicyBytes = '{"sentinel":"keep-policy"}\n';
    const initialTokenBytes = 'live-control-token-bytes\n';
    writeMode600(policySnapPath, initialPolicyBytes);
    writeMode600(tokenPath, initialTokenBytes);

    const unreachable: UnreachableObservedChildShift = {
      id6,
      stateDir,
      socketPath,
      reachable: false,
      error: `shift daemon at ${socketPath} timed out after 2000ms`,
    };

    const calls: string[] = [];
    const logged: string[] = [];
    const deps: ReconcilerDeps = {
      policy,
      baseStateDir: tmpBase,
      now: () => 1_700_000_000_000,
      writeSnapshot() {
        calls.push('writeSnapshot');
        return policySnapPath;
      },
      removeSnapshot() {
        calls.push('removeSnapshot');
      },
      async spawnShift() {
        calls.push('spawnShift');
        return makeShiftStatus();
      },
      async reconfigureShift() {
        calls.push('reconfigureShift');
        return makeShiftStatus();
      },
      async drainShift() {
        calls.push('drainShift');
        return makeShiftStatus({ draining: true });
      },
      async endShift(sock) {
        calls.push(`endShift:${sock}`);
      },
      err: (line) => logged.push(line),
    };

    for (const desiredState of ['running', 'draining', 'stopped'] as const) {
      calls.splice(0);
      const reports = await reconcileDesiredShifts(
        [
          {
            id: shiftId,
            name: 'BusyShift',
            desiredState,
            crews: ['alpha'],
            revision: 3,
          },
        ],
        [unreachable],
        deps,
      );
      assert.deepEqual(calls, [], `desiredState=${desiredState} must perform zero mutations on unreachable shift`);
      assert.equal(reports.length, 1);
      assert.equal(reports[0]!.observedState, 'error');
      assert.equal(reports[0]!.appliedRevision, 0);
      assert.equal(reports[0]!.activeAgents, 0);
      assert.equal(reports[0]!.inFlight, 0);
      assert.equal(reports[0]!.error, 'reconcile_failed: child shift temporarily unreachable');
      assert.equal(reports[0]!.error?.includes(tmpBase), false, 'local paths must not leak in Hub report');
      assert.equal(readFileSync(policySnapPath, 'utf8'), initialPolicyBytes);
      assert.equal(readFileSync(tokenPath, 'utf8'), initialTokenBytes);
    }

    // Policy-denied directive still attempts endShift even when unreachable (security enforcement).
    calls.splice(0);
    const deniedReports = await reconcileDesiredShifts(
      [
        {
          id: shiftId,
          name: 'BusyShift',
          desiredState: 'running',
          crews: ['unauthorized-crew'],
          revision: 4,
        },
      ],
      [unreachable],
      deps,
    );
    assert.equal(deniedReports[0]!.observedState, 'policy_denied');
    assert.deepEqual(calls, [`endShift:${socketPath}`, 'removeSnapshot']);
    assert.ok(logged.length >= 3);
  } finally {
    rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('spawnShift stages 0600 .token.pending, verifies child PID, and leaves existing .token untouched on failure', async () => {
  const tmpBase = mkdtempSync(join(tmpdir(), 'ol-spawn-tok-'));
  try {
    const policy = samplePolicy();
    const shiftId = 'shift-token-stage-1';
    const id6 = deriveHostShiftId6(shiftId);
    const stateDir = hostShiftDir(tmpBase, shiftId);
    const socketPath = shiftSocketPath(stateDir);
    const snapshotPath = join(tmpBase, 'h-policy', `${id6}.json`);
    const activeTokenPath = join(tmpBase, 'h-control', `${id6}.token`);
    const pendingTokenPath = join(tmpBase, 'h-control', `${id6}.token.pending`);
    const existingTokenBytes = 'existing-live-token-0123456789abcdef\n';
    writeMode600(activeTokenPath, existingTokenBytes);

    const desired: DesiredShift = {
      id: shiftId,
      name: 'StageShift',
      desiredState: 'running',
      crews: ['alpha'],
      revision: 1,
    };

    // 1. earlyExit while a pre-existing shift answers status with a different PID:
    //    existing .token stays byte-for-byte intact and .token.pending is cleaned up.
    const depsEarlyExit = createDefaultReconcilerDeps({
      policy,
      baseStateDir: tmpBase,
      origin: 'https://hub.example',
      account: 'default',
      owenloopBin: '/fake/owenloop',
      spawnTimeoutMs: 500,
      spawnChild: (() => {
        const child = makeMockChild(90001);
        setTimeout(() => child.emit('exit', 1, null), 20);
        return child;
      }) as unknown as typeof import('node:child_process').spawn,
      request: (async () => makeShiftStatus({ name: 'StageShift', pid: 11111 })) as typeof import('../src/shift/client.ts').requestShift,
    });
    await assert.rejects(
      () => depsEarlyExit.spawnShift({ shift: desired, stateDir, socketPath, snapshotPath }),
      /exited before socket ready/,
    );
    assert.equal(readFileSync(activeTokenPath, 'utf8'), existingTokenBytes);
    assert.equal(existsSync(pendingTokenPath), false);

    // 2. Stale/pre-existing shift answers status with mismatched PID until timeout -> never promotes.
    const depsMismatchTimeout = createDefaultReconcilerDeps({
      policy,
      baseStateDir: tmpBase,
      origin: 'https://hub.example',
      account: 'default',
      owenloopBin: '/fake/owenloop',
      spawnTimeoutMs: 140,
      spawnChild: (() => makeMockChild(90002)) as unknown as typeof import('node:child_process').spawn,
      request: (async () => makeShiftStatus({ name: 'StageShift', pid: 22222 })) as typeof import('../src/shift/client.ts').requestShift,
    });
    await assert.rejects(
      () => depsMismatchTimeout.spawnShift({ shift: desired, stateDir, socketPath, snapshotPath }),
      /timed out waiting for child shift/,
    );
    assert.equal(readFileSync(activeTokenPath, 'utf8'), existingTokenBytes);
    assert.equal(existsSync(pendingTokenPath), false);

    // 3. Stale/pre-existing shift answers status without pid -> never promotes.
    const depsOmittedPidTimeout = createDefaultReconcilerDeps({
      policy,
      baseStateDir: tmpBase,
      origin: 'https://hub.example',
      account: 'default',
      owenloopBin: '/fake/owenloop',
      spawnTimeoutMs: 140,
      spawnChild: (() => makeMockChild(90003)) as unknown as typeof import('node:child_process').spawn,
      request: (async () => makeShiftStatus({ name: 'StageShift' })) as typeof import('../src/shift/client.ts').requestShift,
    });
    await assert.rejects(
      () => depsOmittedPidTimeout.spawnShift({ shift: desired, stateDir, socketPath, snapshotPath }),
      /timed out waiting for child shift/,
    );
    assert.equal(readFileSync(activeTokenPath, 'utf8'), existingTokenBytes);
    assert.equal(existsSync(pendingTokenPath), false);

    // 4. Spawn error cleans up .token.pending without touching .token.
    const depsSpawnErr = createDefaultReconcilerDeps({
      policy,
      baseStateDir: tmpBase,
      origin: 'https://hub.example',
      account: 'default',
      owenloopBin: '/fake/owenloop',
      spawnTimeoutMs: 500,
      spawnChild: (() => {
        const child = makeMockChild(undefined);
        process.nextTick(() => child.emit('error', new Error('spawn ENOENT')));
        return child;
      }) as unknown as typeof import('node:child_process').spawn,
      request: (async () => {
        throw new ShiftClientError('no daemon', { absent: true, code: 'ENOENT' });
      }) as typeof import('../src/shift/client.ts').requestShift,
    });
    await assert.rejects(
      () => depsSpawnErr.spawnShift({ shift: desired, stateDir, socketPath, snapshotPath }),
      /failed to spawn child shift/,
    );
    assert.equal(readFileSync(activeTokenPath, 'utf8'), existingTokenBytes);
    assert.equal(existsSync(pendingTokenPath), false);

    // 5. Verified readiness (response.pid === child.pid) atomically promotes 0600 .token.pending -> .token.
    let childEnvToken: string | undefined;
    let pollCount = 0;
    let sawPendingBeforePromote = false;
    let sawActiveUntouchedDuringPoll = false;
    const depsSuccess = createDefaultReconcilerDeps({
      policy,
      baseStateDir: tmpBase,
      origin: 'https://hub.example',
      account: 'default',
      owenloopBin: '/fake/owenloop',
      spawnTimeoutMs: 1_000,
      spawnChild: ((_cmd: string, _args: readonly string[], options?: { env?: NodeJS.ProcessEnv }) => {
        childEnvToken = options?.env?.[HOST_SHIFT_CONTROL_TOKEN_ENV];
        return makeMockChild(90005);
      }) as unknown as typeof import('node:child_process').spawn,
      request: (async () => {
        pollCount += 1;
        if (pollCount === 1) {
          sawPendingBeforePromote =
            existsSync(pendingTokenPath) &&
            (lstatSync(pendingTokenPath).mode & 0o777) === 0o600 &&
            readFileSync(pendingTokenPath, 'utf8').trim() === childEnvToken;
          sawActiveUntouchedDuringPoll = readFileSync(activeTokenPath, 'utf8') === existingTokenBytes;
          // Pre-existing shift still answering on poll 1 must NOT trigger promotion yet.
          return makeShiftStatus({ name: 'StageShift', pid: 11111 });
        }
        return makeShiftStatus({ name: 'StageShift', pid: 90005 });
      }) as typeof import('../src/shift/client.ts').requestShift,
    });
    const st = await depsSuccess.spawnShift({ shift: desired, stateDir, socketPath, snapshotPath });
    assert.equal(st.pid, 90005);
    assert.equal(sawPendingBeforePromote, true);
    assert.equal(sawActiveUntouchedDuringPoll, true);
    assert.ok(childEnvToken !== undefined && childEnvToken.length === 64);
    assert.equal(readFileSync(activeTokenPath, 'utf8').trim(), childEnvToken);
    assert.equal(lstatSync(activeTokenPath).mode & 0o777, 0o600);
    assert.equal(existsSync(pendingTokenPath), false);
  } finally {
    rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('reconfigureShift, drainShift, and endShift recover from leftover .token.pending after supervisor crash', async () => {
  const tmpBase = mkdtempSync(join(tmpdir(), 'ol-pending-fb-'));
  try {
    const policy = samplePolicy();
    const shiftId = 'shift-crash-recover-1';
    const id6 = deriveHostShiftId6(shiftId);
    const stateDir = hostShiftDir(tmpBase, shiftId);
    const socketPath = shiftSocketPath(stateDir);
    const activeTokenPath = join(tmpBase, 'h-control', `${id6}.token`);
    const pendingTokenPath = join(tmpBase, 'h-control', `${id6}.token.pending`);

    const makeLiveResponder = (liveToken: () => string, endedFlag: { ended: boolean }) => {
      const seenTokens: Array<string | undefined> = [];
      const req = async (_sock: string, request: ShiftRequest): Promise<ShiftResponse> => {
        if (request.op === 'status') {
          if (endedFlag.ended) {
            throw new ShiftClientError('no daemon', { absent: true, code: 'ENOENT' });
          }
          return makeShiftStatus({ pid: 45001 });
        }
        if (request.op === 'reconfigure' || request.op === 'drain' || request.op === 'end') {
          seenTokens.push(request.controlToken);
          if (request.controlToken !== liveToken()) {
            return { error: `${request.op} rejected: invalid supervisor control token` };
          }
          if (request.op === 'end') {
            endedFlag.ended = true;
            return { ok: true, ended: true };
          }
          return makeShiftStatus({
            pid: 45001,
            applied_revision: request.revision ?? 1,
            ...(request.op === 'drain' ? { draining: true } : {}),
          });
        }
        throw new Error(`unexpected op ${request.op}`);
      };
      return { req, seenTokens };
    };

    // 1. Pending-wins on reconfigureShift: stale .token rejected -> .token.pending succeeds and promotes.
    let currentLive = 'pending-live-token-1';
    const ended1 = { ended: false };
    const r1 = makeLiveResponder(() => currentLive, ended1);
    writeMode600(activeTokenPath, 'stale-active-token\n');
    writeMode600(pendingTokenPath, `${currentLive}\n`);
    const deps1 = createDefaultReconcilerDeps({
      policy,
      baseStateDir: tmpBase,
      origin: 'https://hub.example',
      account: 'default',
      owenloopBin: '/fake/owenloop',
      request: r1.req as typeof import('../src/shift/client.ts').requestShift,
    });
    const reconf = await deps1.reconfigureShift(socketPath, { revision: 2, crews: ['alpha'] });
    assert.equal(reconf.applied_revision, 2);
    assert.deepEqual(r1.seenTokens, ['stale-active-token', 'pending-live-token-1']);
    assert.equal(readFileSync(activeTokenPath, 'utf8').trim(), 'pending-live-token-1');
    assert.equal(existsSync(pendingTokenPath), false);

    // 2. Active-wins on reconfigureShift cleans up stale .token.pending.
    writeMode600(pendingTokenPath, 'stale-leftover-pending\n');
    r1.seenTokens.splice(0);
    await deps1.reconfigureShift(socketPath, { revision: 3, crews: ['alpha'] });
    assert.deepEqual(r1.seenTokens, ['pending-live-token-1']);
    assert.equal(readFileSync(activeTokenPath, 'utf8').trim(), 'pending-live-token-1');
    assert.equal(existsSync(pendingTokenPath), false);

    // 3. Pending-wins on drainShift promotes pending token and removes .token.pending.
    currentLive = 'pending-live-token-2';
    writeMode600(activeTokenPath, 'stale-active-token-2\n');
    writeMode600(pendingTokenPath, `${currentLive}\n`);
    r1.seenTokens.splice(0);
    const drained = await deps1.drainShift(socketPath, 4);
    assert.equal(drained.draining, true);
    assert.deepEqual(r1.seenTokens, ['stale-active-token-2', 'pending-live-token-2']);
    assert.equal(readFileSync(activeTokenPath, 'utf8').trim(), 'pending-live-token-2');
    assert.equal(existsSync(pendingTokenPath), false);

    // 4. Pending-wins on endShift succeeds and cleans up both token files.
    currentLive = 'pending-live-token-3';
    writeMode600(activeTokenPath, 'stale-active-token-3\n');
    writeMode600(pendingTokenPath, `${currentLive}\n`);
    r1.seenTokens.splice(0);
    await deps1.endShift(socketPath);
    assert.deepEqual(r1.seenTokens, ['stale-active-token-3', 'pending-live-token-3']);
    assert.equal(existsSync(activeTokenPath), false);
    assert.equal(existsSync(pendingTokenPath), false);
  } finally {
    rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('endShift self-heals mismatched token via verified-PID SIGTERM, refuses invalid/unrelated PIDs, and supports 0.5.91 omitted-pid fallback', async () => {
  const tmpBase = mkdtempSync(join(tmpdir(), 'ol-end-heal-'));
  try {
    const policy = samplePolicy();
    const shiftId = 'shift-self-heal-1';
    const id6 = deriveHostShiftId6(shiftId);
    const stateDir = hostShiftDir(tmpBase, shiftId);
    const socketPath = shiftSocketPath(stateDir);
    const activeTokenPath = join(tmpBase, 'h-control', `${id6}.token`);
    const pendingTokenPath = join(tmpBase, 'h-control', `${id6}.token.pending`);

    // 1. Valid verified status.pid -> sends SIGTERM, waits for socket absent, removes tokens, never logs token.
    const corruptSecret = 'corrupt-token-never-log-me-9999';
    writeMode600(activeTokenPath, `${corruptSecret}\n`);
    writeMode600(pendingTokenPath, 'also-wrong-pending\n');
    let socketClosed = false;
    const signalsSent: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    let findCalled = 0;
    const errLines: string[] = [];

    const depsVerified = createDefaultReconcilerDeps({
      policy,
      baseStateDir: tmpBase,
      origin: 'https://hub.example',
      account: 'default',
      owenloopBin: '/fake/owenloop',
      socketTimeoutMs: 1_000,
      err: (line) => errLines.push(line),
      verifyManagedShiftPid: async (pid, dir) => pid === 42424 && dir === stateDir,
      findManagedShiftPid: async () => {
        findCalled += 1;
        return 42424;
      },
      signalPid: (pid, signal) => {
        signalsSent.push({ pid, signal });
        socketClosed = true;
      },
      request: (async (_sock: string, req: ShiftRequest): Promise<ShiftResponse> => {
        if (req.op === 'end') return { error: 'end rejected: invalid supervisor control token' };
        if (req.op === 'status') {
          if (socketClosed) {
            throw new ShiftClientError('no daemon', { absent: true, code: 'ENOENT' });
          }
          return makeShiftStatus({ pid: 42424 });
        }
        throw new Error(`unexpected op ${req.op}`);
      }) as typeof import('../src/shift/client.ts').requestShift,
    });
    await depsVerified.endShift(socketPath);
    assert.deepEqual(signalsSent, [{ pid: 42424, signal: 'SIGTERM' }]);
    assert.equal(findCalled, 0, 'must not scan process table when status.pid is present');
    assert.equal(existsSync(activeTokenPath), false);
    assert.equal(existsSync(pendingTokenPath), false);
    assert.equal(errLines.some((l) => l.includes(corruptSecret)), false, 'must never log token value');

    // 2. Refuses invalid (<= 1), self (process.pid), and unverified status.pid without falling back to findManagedShiftPid.
    for (const badPid of [0, 1, process.pid, 51515]) {
      writeMode600(activeTokenPath, 'corrupt-token\n');
      const badSignals: number[] = [];
      let badFindCalled = 0;
      const depsRefuse = createDefaultReconcilerDeps({
        policy,
        baseStateDir: tmpBase,
        origin: 'https://hub.example',
        account: 'default',
        owenloopBin: '/fake/owenloop',
        verifyManagedShiftPid: async () => false,
        findManagedShiftPid: async () => {
          badFindCalled += 1;
          return 77777;
        },
        signalPid: (pid) => {
          badSignals.push(pid);
        },
        request: (async (_sock: string, req: ShiftRequest): Promise<ShiftResponse> => {
          if (req.op === 'end') return { error: 'end rejected: invalid supervisor control token' };
          return makeShiftStatus({ pid: badPid });
        }) as typeof import('../src/shift/client.ts').requestShift,
      });
      await assert.rejects(
        () => depsRefuse.endShift(socketPath),
        /end failed: end rejected: invalid supervisor control token/,
      );
      assert.deepEqual(badSignals, [], `must never signal bad pid ${badPid}`);
      assert.equal(badFindCalled, 0, 'must never fall back to process scan when status.pid is present');
      assert.equal(existsSync(activeTokenPath), true, 'token file must remain untouched on refused recovery');
    }

    // 3. Pre-upgrade 0.5.91 daemon omitting status.pid -> recovers via unique verified findManagedShiftPid.
    writeMode600(activeTokenPath, 'corrupt-token-0591\n');
    let legacyClosed = false;
    const legacySignals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const depsLegacy = createDefaultReconcilerDeps({
      policy,
      baseStateDir: tmpBase,
      origin: 'https://hub.example',
      account: 'default',
      owenloopBin: '/fake/owenloop',
      socketTimeoutMs: 1_000,
      findManagedShiftPid: async (dir) => (dir === stateDir ? 61616 : undefined),
      signalPid: (pid, signal) => {
        legacySignals.push({ pid, signal });
        legacyClosed = true;
      },
      request: (async (_sock: string, req: ShiftRequest): Promise<ShiftResponse> => {
        if (req.op === 'end') return { error: 'end rejected: invalid supervisor control token' };
        if (legacyClosed) {
          throw new ShiftClientError('no daemon', { absent: true, code: 'ENOENT' });
        }
        return makeShiftStatus(); // pid omitted (pre-upgrade 0.5.91)
      }) as typeof import('../src/shift/client.ts').requestShift,
    });
    await depsLegacy.endShift(socketPath);
    assert.deepEqual(legacySignals, [{ pid: 61616, signal: 'SIGTERM' }]);
    assert.equal(existsSync(activeTokenPath), false);

    // 3b. Pre-upgrade omitted-pid fallback refuses SIGTERM when no unique verified PID is found.
    writeMode600(activeTokenPath, 'corrupt-token-0591-none\n');
    const noneSignals: number[] = [];
    const depsLegacyNone = createDefaultReconcilerDeps({
      policy,
      baseStateDir: tmpBase,
      origin: 'https://hub.example',
      account: 'default',
      owenloopBin: '/fake/owenloop',
      findManagedShiftPid: async () => undefined,
      signalPid: (pid) => {
        noneSignals.push(pid);
      },
      request: (async (_sock: string, req: ShiftRequest): Promise<ShiftResponse> => {
        if (req.op === 'end') return { error: 'end rejected: invalid supervisor control token' };
        return makeShiftStatus();
      }) as typeof import('../src/shift/client.ts').requestShift,
    });
    await assert.rejects(
      () => depsLegacyNone.endShift(socketPath),
      /end failed: end rejected: invalid supervisor control token/,
    );
    assert.deepEqual(noneSignals, []);
    assert.equal(existsSync(activeTokenPath), true);

    // 4. Socket fails to close after SIGTERM -> throws timeout error and leaves token files intact.
    writeMode600(activeTokenPath, 'stuck-token\n');
    const depsCloseTimeout = createDefaultReconcilerDeps({
      policy,
      baseStateDir: tmpBase,
      origin: 'https://hub.example',
      account: 'default',
      owenloopBin: '/fake/owenloop',
      socketTimeoutMs: 120,
      verifyManagedShiftPid: async () => true,
      signalPid: () => {
        // Process ignores SIGTERM / stays open past deadline.
      },
      request: (async (_sock: string, req: ShiftRequest): Promise<ShiftResponse> => {
        if (req.op === 'end') return { error: 'end rejected: invalid supervisor control token' };
        return makeShiftStatus({ pid: 62626 });
      }) as typeof import('../src/shift/client.ts').requestShift,
    });
    await assert.rejects(
      () => depsCloseTimeout.endShift(socketPath),
      /timed out waiting for child shift socket to close after SIGTERM recovery/,
    );
    assert.equal(existsSync(activeTokenPath), true);
  } finally {
    rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('endShift default OS PID verification falls back to pgrep when ps is blocked (sandboxed macOS) and still rejects unrelated processes', async () => {
  const tmpBase = mkdtempSync(join(tmpdir(), 'ol-os-pid-'));
  const fakeBinDir = join(tmpBase, 'bin');
  const prevPath = process.env['PATH'] ?? '';
  let dummyShift: ChildProcess | undefined;
  let unrelatedProc: ChildProcess | undefined;
  try {
    const policy = samplePolicy();
    const shiftId = 'shift-os-verify-1';
    const id6 = deriveHostShiftId6(shiftId);
    const stateDir = hostShiftDir(tmpBase, shiftId);
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const socketPath = shiftSocketPath(stateDir);
    const activeTokenPath = join(tmpBase, 'h-control', `${id6}.token`);

    // Spawn a real dummy node process with shift start --state-dir <stateDir> in argv,
    // plus an unrelated node process without shift start.
    dummyShift = spawn(
      process.execPath,
      [
        '-e',
        'process.on("SIGTERM", () => process.exit(0)); setTimeout(() => {}, 15000);',
        'shift',
        'start',
        'alpha',
        '--state-dir',
        stateDir,
      ],
      { stdio: 'ignore' },
    );
    unrelatedProc = spawn(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => process.exit(0)); setTimeout(() => {}, 15000);'],
      { stdio: 'ignore' },
    );
    assert.ok(typeof dummyShift.pid === 'number' && dummyShift.pid > 1);
    assert.ok(typeof unrelatedProc.pid === 'number' && unrelatedProc.pid > 1);
    // Give the OS a moment to populate process argv.
    await new Promise<void>((r) => setTimeout(r, 100));

    // Prepend failing `ps` and `pgrep` shims (simulating strict macOS sandbox-exec where
    // setuid `/bin/ps` returns EPERM and `pgrep` cannot reach `com.apple.sysmond`).
    if (process.platform === 'darwin') {
      mkdirSync(fakeBinDir, { recursive: true, mode: 0o700 });
      const fakePs = join(fakeBinDir, 'ps');
      writeFileSync(fakePs, '#!/bin/sh\nexit 126\n', { mode: 0o700 });
      chmodSync(fakePs, 0o700);
      const fakePgrep = join(fakeBinDir, 'pgrep');
      writeFileSync(
        fakePgrep,
        '#!/bin/sh\necho "pgrep: Cannot get process list" >&2\nexit 0\n',
        { mode: 0o700 },
      );
      chmodSync(fakePgrep, 0o700);
      process.env['PATH'] = `${fakeBinDir}:${prevPath}`;
    } else if (process.platform !== 'linux') {
      mkdirSync(fakeBinDir, { recursive: true, mode: 0o700 });
      const fakePs = join(fakeBinDir, 'ps');
      writeFileSync(fakePs, '#!/bin/sh\nexit 126\n', { mode: 0o700 });
      chmodSync(fakePs, 0o700);
      process.env['PATH'] = `${fakeBinDir}:${prevPath}`;
    }

    // 1. Real defaultVerifyManagedShiftPid rejects the unrelated process PID.
    writeMode600(activeTokenPath, 'corrupt-token\n');
    const unrelatedSignals: number[] = [];
    const depsUnrelated = createDefaultReconcilerDeps({
      policy,
      baseStateDir: tmpBase,
      origin: 'https://hub.example',
      account: 'default',
      owenloopBin: '/fake/owenloop',
      signalPid: (pid) => {
        unrelatedSignals.push(pid);
      },
      request: (async (_sock: string, req: ShiftRequest): Promise<ShiftResponse> => {
        if (req.op === 'end') return { error: 'end rejected: invalid supervisor control token' };
        return makeShiftStatus({ pid: unrelatedProc!.pid! });
      }) as typeof import('../src/shift/client.ts').requestShift,
    });
    await assert.rejects(
      () => depsUnrelated.endShift(socketPath),
      /end failed: end rejected: invalid supervisor control token/,
    );
    assert.deepEqual(unrelatedSignals, []);

    // 2. Real defaultVerifyManagedShiftPid accepts dummyShift.pid even when `ps` fails (pgrep fallback).
    let closed1 = false;
    const verifiedSignals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const depsVerified = createDefaultReconcilerDeps({
      policy,
      baseStateDir: tmpBase,
      origin: 'https://hub.example',
      account: 'default',
      owenloopBin: '/fake/owenloop',
      signalPid: (pid, sig) => {
        verifiedSignals.push({ pid, signal: sig });
        closed1 = true;
      },
      request: (async (_sock: string, req: ShiftRequest): Promise<ShiftResponse> => {
        if (req.op === 'end') return { error: 'end rejected: invalid supervisor control token' };
        if (closed1) throw new ShiftClientError('no daemon', { absent: true, code: 'ENOENT' });
        return makeShiftStatus({ pid: dummyShift!.pid! });
      }) as typeof import('../src/shift/client.ts').requestShift,
    });
    await depsVerified.endShift(socketPath);
    assert.deepEqual(verifiedSignals, [{ pid: dummyShift.pid, signal: 'SIGTERM' }]);

    // 3. Real defaultFindManagedShiftPid (omitted status.pid) also recovers dummyShift.pid via pgrep fallback.
    writeMode600(activeTokenPath, 'corrupt-token-legacy\n');
    let closed2 = false;
    const foundSignals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const depsLegacyFind = createDefaultReconcilerDeps({
      policy,
      baseStateDir: tmpBase,
      origin: 'https://hub.example',
      account: 'default',
      owenloopBin: '/fake/owenloop',
      signalPid: (pid, sig) => {
        foundSignals.push({ pid, signal: sig });
        closed2 = true;
      },
      request: (async (_sock: string, req: ShiftRequest): Promise<ShiftResponse> => {
        if (req.op === 'end') return { error: 'end rejected: invalid supervisor control token' };
        if (closed2) throw new ShiftClientError('no daemon', { absent: true, code: 'ENOENT' });
        return makeShiftStatus(); // pid omitted (pre-upgrade 0.5.91)
      }) as typeof import('../src/shift/client.ts').requestShift,
    });
    await depsLegacyFind.endShift(socketPath);
    assert.deepEqual(foundSignals, [{ pid: dummyShift.pid, signal: 'SIGTERM' }]);
  } finally {
    process.env['PATH'] = prevPath;
    if (dummyShift !== undefined && dummyShift.exitCode === null) dummyShift.kill('SIGKILL');
    if (unrelatedProc !== undefined && unrelatedProc.exitCode === null) unrelatedProc.kill('SIGKILL');
    rmSync(tmpBase, { recursive: true, force: true });
  }
});
