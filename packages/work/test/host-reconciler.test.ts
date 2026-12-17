import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHostLoop } from '../src/host/loop.ts';
import type { HostPolicy } from '../src/host/policy.ts';
import {
  reconcileDesiredShifts,
  type ObservedChildShift,
  type ReconcilerDeps,
} from '../src/host/reconciler.ts';
import { deriveHostShiftId6 } from '../src/host/validator.ts';
import type { HubClient } from '../src/hub/client.ts';
import {
  HubError,
  type DesiredShift,
  type HostEnvelope,
  type ObservedShiftReport,
} from '../src/hub/types.ts';
import type { ShiftStatus } from '../src/shift/protocol.ts';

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

  const live = new Map<string, ObservedChildShift>();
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
    async drainShift(socketPath) {
      events.push(`drain:${socketPath}`);
      for (const obs of live.values()) {
        if (obs.socketPath === socketPath) {
          obs.status = { ...obs.status, draining: true };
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

  // 4. Draining transition (and idempotent second pass).
  events.splice(0);
  const shiftA3: DesiredShift = { ...shiftA2, desiredState: 'draining', revision: 3 };
  const r4 = await reconcileDesiredShifts([shiftA3], [...live.values()], deps);
  assert.equal(r4[0]!.observedState, 'draining');
  assert.equal(events.filter((e) => e.startsWith('drain:')).length, 1);

  events.splice(0);
  const r4b = await reconcileDesiredShifts([shiftA3], [...live.values()], deps);
  assert.equal(r4b[0]!.observedState, 'draining');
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
