/**
 * PHASE 4 — THE RESUME DECISION, driven through `createAgentRunLoop`.
 *
 * `test/agent-rejection.test.ts` covers what the delta SAYS. This file covers
 * WHICH PATH the loop takes and what it hands the adapter:
 *
 *   resume       `deliver(prevRef, delta, args, onEvent)` — the prior session's
 *                token, only the new reasons, and NO brief.
 *   cold replay  `start(args)` with the ordinary brief PLUS a trailing rejection
 *                section, because the session is gone but the reasons still have
 *                to arrive.
 *   cold start   `start(args)` with just the brief — nothing new to say.
 *
 * Every precondition is exercised one at a time against an otherwise-resumable
 * baseline, so a failure names the exact condition that broke rather than "resume
 * stopped working".
 *
 * Hermetic: injected `HubClient`, injected `latestSession` and `dirExists` (no
 * filesystem), and a fake adapter (no harness process).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createAgentRunLoop,
  MAX_SESSION_IDLE_TIMEOUTS,
  type AdapterResolution,
  type AgentRunLoopOptions,
  type AgentRunOutcome,
} from '../src/agent/loop.ts';
import type { NormalizedStepSpec } from '../src/bundle/types.ts';
import { createFakeAdapter, type FakeAdapter } from '../src/harness/fake.ts';
import {
  HarnessIdleTimeoutError,
  HarnessStreamDisconnectedError,
  HarnessTurnError,
  ResumeUnavailableError,
  type AgentEvent,
  type HarnessAdapter,
  type HarnessSessionRef,
  type ResumeTier,
  type StepPermissions,
} from '../src/harness/contract.ts';
import {
  appendSession,
  latestForTask,
  normalizeConsumedFingerprint,
  readSessions,
  sessionsPath,
  type SessionRecord,
} from '../src/harness/session-store.ts';
import type { HubClient } from '../src/hub/client.ts';
import type { ContactHolder, GetOrderResponse, OrderPacket, ReasonEntry } from '../src/hub/types.ts';
import { normalizeStepPermissions } from '../src/harness/permissions.ts';
import { buildDef } from '../../../src/defs.ts';

const HOLDER: ContactHolder = { kind: 'exec', id: 'host:99' };
const CWD = '/work/wf1/run1';
const TEMPLATE = ['# brief', 'order: __OWENLOOP_ORDER__', 'do the work'].join('\n');

const macrotaskSleep = (): Promise<void> => new Promise((r) => setImmediate(r));

const reason = (at: number, text: string): ReasonEntry => ({
  at,
  action: 'reject',
  kind: 'judgment',
  by: 'reviewer',
  text,
});

interface OrderOpts {
  reasons?: ReasonEntry[];
  workdir?: string;
  claimed?: boolean;
  outcome?: string;
  consumedFingerprint?: Record<string, number>;
  /** The hub mints a fresh run id on every claim. Overridable so a test can
   *  offer the SAME task twice the way the hub actually does. */
  run?: string;
}

/** A re-offered AGENT order: owed path `out`, with a reason thread. */
function rejectedOrder(o: OrderOpts = {}): GetOrderResponse {
  const run = o.run ?? 'run1';
  const packet: OrderPacket = {
    run,
    workflow: 'wf1',
    step: 'builder',
    key: 'k',
    inputs: [],
    outputs: ['out'],
    ...(o.workdir !== undefined ? { workdir: o.workdir } : {}),
    defDigest: 'test-agent-digest',
    consumes: {},
    ...(o.consumedFingerprint !== undefined ? { consumedFingerprint: o.consumedFingerprint } : {}),
    owes: [
      {
        path: 'out',
        judgmentRejects: 1,
        schemaRejects: 0,
        reasons: o.reasons ?? [reason(500, 'the null check is still missing')],
      },
    ],
  };
  return {
    text: '',
    workflow: 'wf1',
    run,
    order: packet,
    lease: { claimed: o.claimed ?? true, ...(o.outcome !== undefined ? { outcome: o.outcome } : {}) },
  };
}

function mockHub(responses: GetOrderResponse[]): HubClient {
  let i = 0;
  return {
    // Not exercised here: the byte-bodied upload has its own tests.
    async putFileArtifact() {
      throw new Error('putFileArtifact is not exercised by this test');
    },
    async getOrder() {
      return responses[Math.min(i++, responses.length - 1)]!;
    },
    async heartbeat() {
      return { text: '' };
    },
    async release() {
      return { text: '' };
    },
    async submit() {
      return { text: '', outcome: 'green' };
    },
    async whatsNext() {
      return { text: '' };
    },
    async reject() { return { text: '', ok: true }; },
    async ask() { return { text: '', ok: true }; },
    // The tool-approval gate is not exercised by these tests; a fake that never
    // opens an approval, and a non-answer is a denial.
    async requestApproval() { return { text: '', ok: false }; },
    async answerApproval() { return { text: '', ok: false }; },
    async listPendingApprovals() { return { text: '', approvals: [] }; },
    async reportResolution(req) {
      return { text: '', workflow: req.workflow, run: req.run, step: '', recorded: true, claimed: true };
    },
    async whoami() {
      return {
        text: '',
        orgId: '',
        orgName: '',
        actor: { id: '', kind: 'agent', role: 'agent', scopes: [] },
        tokenStatus: 'active',
        authMethod: 'token',
      };
    },
    async wake() {
      return { text: '', cursor: 0, changed: false };
    },
    async presencePing(req) {
      return { text: '', ok: true, name: req.name, lastSeen: 0 };
    },
  };
}

/** The prior session row a resume would resume INTO. Resumable by default. */
const priorSession = (over: Partial<SessionRecord> = {}): SessionRecord => ({
  workflow: 'wf1',
  run: 'run1',
  step: 'builder',
  order: 'wf1/run1',
  attempt: 1,
  harness: 'fake',
  token: 'tok-prior',
  cwd: CWD,
  status: 'turn-ended',
  createdAt: 100,
  updatedAt: 200,
  ...over,
});

interface RunOpts {
  adapter?: HarnessAdapter;
  responses?: GetOrderResponse[];
  prev?: SessionRecord | null;
  dirExists?: (p: string) => boolean;
  resumeTier?: ResumeTier;
  permissions?: StepPermissions;
  observeNativeOrder?: AgentRunLoopOptions['observeNativeOrder'];
  leaseFactory?: AgentRunLoopOptions['leaseFactory'];
  onSessionRecord?: (record: SessionRecord) => void;
  now?: () => number;
  /** The loop's own run id. Must match the offered packet's run. */
  run?: string;
  /**
   * Path to a REAL `sessions.jsonl`. When set, the three session hooks are wired
   * to the shipped store functions instead of the constant stubs, so the test
   * exercises the actual keying rather than a fixture's answer.
   */
  store?: string;
}

interface Ran {
  outcome: AgentRunOutcome;
  records: SessionRecord[];
  errs: string[];
  outs: string[];
}

async function runLoop(o: RunOpts = {}): Promise<Ran> {
  const adapter = o.adapter ?? createFakeAdapter({ id: 'fake' });
  const records: SessionRecord[] = [];
  const errs: string[] = [];
  const outs: string[] = [];
  const resolution: AdapterResolution = {
    id: 'fake',
    adapter: o.resumeTier === undefined ? adapter : { ...adapter, resumeTier: o.resumeTier },
    registered: ['fake'],
  };
  const opts: AgentRunLoopOptions = {
    hub: mockHub(o.responses ?? [rejectedOrder(), rejectedOrder({ claimed: false, outcome: 'green' })]),
    workflow: 'wf1',
    run: o.run ?? 'run1',
    holder: HOLDER,
    origin: 'https://hub.example',
    account: 'acct-1',
    cwd: CWD,
    loadStep: async (): Promise<NormalizedStepSpec | null> => ({
      step: 'builder',
      brief: TEMPLATE,
      permissions: o.permissions ?? { extensions: {} },
    }),
    resolveAdapter: () => resolution,
    resolveCrewRosters: () => ({ ok: true, rosters: [] }),
    harnessAvailable: (id) => id === 'fake',
    // This fixture exercises resume rendering, not the consume-side trust
    // boundary. Admit the synthetic rejection thread so the loop can reach
    // the resume paths under test.
    consumedVerifier: async (order) => ({ ok: true as const, order, warnings: [] }),
    ...(o.observeNativeOrder === undefined ? {} : { observeNativeOrder: o.observeNativeOrder }),
    ...(o.leaseFactory === undefined ? {} : { leaseFactory: o.leaseFactory }),
    appendSession: (rec) => {
      records.push(rec);
      o.onSessionRecord?.(rec);
      if (o.store !== undefined) appendSession(o.store, rec);
    },
    nextAttempt: (task) => {
      if (o.store === undefined) return 2;
      const prev = latestForTask(o.store, task);
      return prev === null ? 1 : prev.attempt + 1;
    },
    latestSession: (task) =>
      o.store !== undefined
        ? latestForTask(o.store, task)
        : o.prev === undefined
          ? priorSession()
          : o.prev,
    dirExists: o.dirExists ?? ((): boolean => true),
    sleep: macrotaskSleep,
    now: o.now ?? (() => 1_000),
    out: (l) => outs.push(l),
    err: (l) => errs.push(l),
    heartbeatIntervalMs: 60_000,
    confirmIntervalMs: 1,
    submitGraceMs: 0,
  };
  const outcome = await createAgentRunLoop(opts).run();
  return { outcome, records, errs, outs };
}

/** Every adapter call kind, in order. */
const kinds = (a: FakeAdapter): string[] => a.calls.map((c) => c.kind);

// ---- the resumable baseline --------------------------------------------------

test('all preconditions hold ⇒ RESUME: deliver on the prior token, delta only, no brief', async () => {
  const adapter = createFakeAdapter({ id: 'fake', token: 'tok-new' });
  const ran = await runLoop({ adapter });

  assert.deepEqual(kinds(adapter), ['deliver', 'stop'], 'no start — the session is reused');
  const d = adapter.calls.find((c) => c.kind === 'deliver');
  assert.ok(d !== undefined && d.kind === 'deliver');

  // The PRIOR token, not a freshly minted one.
  assert.deepEqual(d.ref, { harness: 'fake', token: 'tok-prior' });

  // The delta, and ONLY the delta.
  assert.match(d.message, /Your submission for `out` was rejected/);
  assert.match(d.message, /the null check is still missing/);
  assert.ok(!d.message.includes('# brief'), 'THE point of the phase: the brief is not re-sent');
  assert.ok(!d.message.includes('do the work'));

  // The widened third argument really carried the cwd and the permission bag.
  assert.equal(d.args.cwd, CWD);
  assert.notEqual(d.args.permissions, undefined);

  // The log says resume, and says how much was new.
  assert.match(ran.errs.join('\n'), /resuming session tok-prior .* with 1 new rejection reason \(no brief re-sent\)/);
  assert.match(ran.outs.join('\n'), /attempt 2, resume\)/);
});

test('a re-offer under a FRESH run id still finds its predecessor and resumes', async () => {
  // THE REGRESSION THIS FILE'S FIXTURE COULD NOT CATCH. Every other test here
  // stubs `latestSession` with a constant, so it proves what the loop DOES with a
  // predecessor, never whether the real store can FIND one. This test wires the
  // shipped `latestForTask` over a real `sessions.jsonl` and offers the same
  // engine task twice, each time under a different run id — which is exactly what
  // the hub does, because it mints a fresh run on every claim.
  //
  // Keyed on `(workflow, run, step)` the second firing found nothing, every
  // firing was attempt 1, and the whole resume path above was unreachable in
  // production. Keyed on `(workflow, step, key)` it finds the first firing's row.
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-resume-key-'));
  const store = sessionsPath(dir);
  try {
    // FIRING ONE — nothing recorded yet, so this must be a cold start.
    const first = createFakeAdapter({ id: 'fake', token: 'tok-session-1' });
    const one = await runLoop({
      adapter: first,
      store,
      run: 'run1',
      responses: [rejectedOrder({ run: 'run1' }), rejectedOrder({ run: 'run1', claimed: false, outcome: 'green' })],
    });
    assert.deepEqual(kinds(first), ['start', 'stop'], 'first firing has no session to resume into');
    assert.equal(one.records[0]!.attempt, 1);
    assert.equal(one.records[0]!.key, 'k', 'the row carries the task key that makes it findable');

    // FIRING TWO — same workflow, same step, same key, DIFFERENT run. A newer
    // reason, because a resume with nothing new to say is declined on purpose.
    const second = createFakeAdapter({ id: 'fake', token: 'tok-session-2' });
    const two = await runLoop({
      adapter: second,
      store,
      run: 'run2',
      responses: [
        rejectedOrder({ run: 'run2', reasons: [reason(500, 'the null check is still missing'), reason(900, 'and now the retry is unbounded')] }),
        rejectedOrder({ run: 'run2', claimed: false, outcome: 'green' }),
      ],
    });

    assert.deepEqual(kinds(second), ['deliver', 'stop'], 'the second firing RESUMES');
    const d = second.calls.find((c) => c.kind === 'deliver');
    assert.ok(d !== undefined && d.kind === 'deliver');
    assert.deepEqual(d.ref, { harness: 'fake', token: 'tok-session-1' }, "firing one's token");
    assert.ok(!d.message.includes('# brief'), 'the brief is not re-sent');
    // Only the reason firing one had not already heard.
    assert.match(d.message, /and now the retry is unbounded/);
    assert.ok(!d.message.includes('the null check is still missing'), 'already delivered in firing one');

    assert.equal(two.records[0]!.attempt, 2, 'the attempt count crosses the run boundary too');
    assert.equal(two.records[0]!.run, 'run2', 'while the row still records the run it was written under');
    assert.equal(latestForTask(store, { workflow: 'wf1', step: 'builder', key: 'k' })?.run, 'run2');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('inherited judge policy preflight refuses a resumable order before deliver', async () => {
  const adapter = createFakeAdapter({ id: 'fake' });
  adapter.preflight = (permissions) =>
    permissions.network === 'owenloop-only'
      ? [{ field: 'network', message: "network 'owenloop-only' is unsupported" }]
      : [];
  const def = buildDef({
    name: 'resumeJudgePolicy',
    inputs: [{ name: 'question', seedOwed: true }],
    steps: [{
      name: 'researcher',
      consumes: ['question'],
      produces: [{ name: 'report', judges: [{ name: 'completeness', body: 'evaluate' }] }],
      x: { harness: { network: 'owenloop-only' } },
    }],
  });
  const judge = def.steps.find((step) => step.name.endsWith('.completeness'))!;
  const bag = judge.x!['harness'] as Record<string, unknown>;

  const ran = await runLoop({
    adapter,
    permissions: normalizeStepPermissions(bag, judge),
  });

  assert.equal(ran.outcome, 'incompatible-harness-policy');
  assert.deepEqual(adapter.calls, [], 'preflight must run before deliver or stop');
  assert.match(
    ran.errs.join('\n'),
    /harness policy refusal.*network.*owenloop-only.*unsupported/,
  );
});

test('a resumed attempt writes rows under the PRIOR token and carries the session birth time', async () => {
  const ran = await runLoop();

  // `deliver` emits no `started`, so the 'active' row has to be written by the
  // loop itself — that is the only thing that makes "same session" observable.
  assert.deepEqual(ran.records.map((r) => r.status), ['active', 'turn-ended', 'submitted']);
  for (const r of ran.records) {
    assert.equal(r.token, 'tok-prior', 'the resumed rows share the prior session token');
    assert.equal(r.createdAt, 100, "createdAt is the SESSION's birth, not this attempt's");
    assert.equal(r.attempt, 2);
  }
});

test('the watermark advances to the newest delivered reason — but only AFTER `deliver` resolved', async () => {
  const ran = await runLoop({
    prev: priorSession({ deliveredReasonAt: 100 }),
    responses: [
      rejectedOrder({ reasons: [reason(500, 'first'), reason(900, 'second')] }),
      rejectedOrder({ claimed: false, outcome: 'green' }),
    ],
  });

  // The pre-deliver 'active' row is the one the next firing reads if this turn
  // never completes, so it must still say what the session has actually heard.
  assert.deepEqual(ran.records.map((r) => r.status), ['active', 'turn-ended', 'submitted']);
  assert.equal(ran.records[0]!.deliveredReasonAt, 100, 'written before `deliver` — the PRIOR watermark');
  assert.equal(ran.records[1]!.deliveredReasonAt, 900, 'the delta landed, so the watermark is now honest');
  assert.equal(ran.records[2]!.deliveredReasonAt, 900);
});

test('reasons at or below the prior watermark are not re-delivered', async () => {
  const adapter = createFakeAdapter({ id: 'fake' });
  await runLoop({
    adapter,
    prev: priorSession({ deliveredReasonAt: 500 }),
    responses: [
      rejectedOrder({ reasons: [reason(500, 'ALREADY SAID'), reason(900, 'genuinely new')] }),
      rejectedOrder({ claimed: false, outcome: 'green' }),
    ],
  });
  const d = adapter.calls.find((c) => c.kind === 'deliver');
  assert.ok(d !== undefined && d.kind === 'deliver');
  assert.ok(!d.message.includes('ALREADY SAID'));
  assert.match(d.message, /genuinely new/);
});

// ---- one failing precondition at a time --------------------------------------
//
// Each case below is the baseline with EXACTLY ONE condition broken, and each
// asserts a COLD path rather than an error: a session that cannot be resumed is
// an ordinary, documented outcome.

interface ColdCase {
  name: string;
  opts: RunOpts;
  /** 'cold replay' when the reasons still have to travel; 'cold start' when
   *  there is nothing new to say. */
  path: 'cold replay' | 'cold start';
}

const COLD_CASES: ColdCase[] = [
  {
    name: 'prev === null — the first firing has no session to resume',
    opts: { prev: null },
    path: 'cold replay',
  },
  {
    name: "prev.token === '' — the row predates its `started` event, so no provider token was minted",
    opts: { prev: priorSession({ token: '' }) },
    path: 'cold replay',
  },
  {
    name: 'prev.harness !== the resolved id — a token means nothing in a different vendor',
    opts: { prev: priorSession({ harness: 'some-other-adapter' }) },
    path: 'cold replay',
  },
  {
    name: "prev.status === 'dead' — a session recorded dead is not resumable",
    opts: { prev: priorSession({ status: 'dead' }) },
    path: 'cold replay',
  },
  {
    name: "resumeTier === 'replay' — the adapter says it has no resume at all",
    opts: { resumeTier: 'replay' },
    path: 'cold replay',
  },
  {
    name: 'prev.cwd !== the resolved cwd — the session is scoped to the wrong place',
    opts: { prev: priorSession({ cwd: '/somewhere/else' }) },
    path: 'cold replay',
  },
  {
    name: 'the recorded cwd no longer exists — a reaped work dir invalidates the session',
    opts: { dirExists: (): boolean => false },
    path: 'cold replay',
  },
];

for (const c of COLD_CASES) {
  test(`cold path because ${c.name}`, async () => {
    const adapter = createFakeAdapter({ id: 'fake' });
    const ran = await runLoop({ ...c.opts, adapter });

    assert.deepEqual(kinds(adapter), ['start', 'stop'], 'start, never deliver');
    const s = adapter.calls.find((x) => x.kind === 'start');
    assert.ok(s !== undefined && s.kind === 'start');
    assert.match(s.args.brief, /# brief/, 'the session is gone, so the brief comes back');
    assert.match(
      s.args.brief,
      /Your submission for `out` was rejected/,
      'and the reasons still have to arrive, or the fresh agent repeats the rejected submission',
    );
    assert.match(ran.outs.join('\n'), new RegExp(`attempt 2, ${c.path}\\)`));
  });
}

test('nothing new to say ⇒ COLD START with a bare brief, not a resume that says nothing', async () => {
  const adapter = createFakeAdapter({ id: 'fake' });
  const ran = await runLoop({
    adapter,
    // The watermark already covers the only reason on the packet.
    prev: priorSession({ deliveredReasonAt: 500 }),
    responses: [rejectedOrder({ reasons: [reason(500, 'said before')] }), rejectedOrder({ claimed: false, outcome: 'green' })],
  });

  assert.deepEqual(kinds(adapter), ['start', 'stop']);
  const s = adapter.calls.find((x) => x.kind === 'start');
  assert.ok(s !== undefined && s.kind === 'start');
  // Pinned to `renderRejection`'s actual section header, not the looser
  // substring 'was rejected' this used to search for: the ordinary brief now
  // carries an input contract whose text includes the phrase "why any previous
  // attempt was rejected", which is a permanent, correct part of every brief and
  // is not a rejection section.
  assert.ok(!s.args.brief.includes('Your submission for'), 'no empty rejection section');
  assert.match(ran.outs.join('\n'), /attempt 2, cold start\)/);
  // The watermark is carried FORWARD, never reset — a cold start with no new
  // feedback must not make already-delivered reasons look undelivered.
  for (const r of ran.records) assert.equal(r.deliveredReasonAt, 500);
});

test('an owed path whose reason thread is empty is a cold start, not a bare "you were rejected"', async () => {
  const adapter = createFakeAdapter({ id: 'fake' });
  const ran = await runLoop({
    adapter,
    responses: [rejectedOrder({ reasons: [] }), rejectedOrder({ claimed: false, outcome: 'green' })],
  });
  assert.deepEqual(kinds(adapter), ['start', 'stop']);
  assert.match(ran.outs.join('\n'), /attempt 2, cold start\)/);
});

// ---- ResumeUnavailableError: fall back IN THE SAME FIRING ---------------------

/** An adapter whose `deliver` always rejects with `RESUME_UNAVAILABLE`, and
 *  whose `start` succeeds. Records both call shapes for inspection. */
function refusingAdapter(): {
  adapter: HarnessAdapter;
  delivers: string[];
  starts: string[];
  stops: HarnessSessionRef[];
} {
  const delivers: string[] = [];
  const starts: string[] = [];
  const stops: HarnessSessionRef[] = [];
  const ref: HarnessSessionRef = { harness: 'fake', token: 'tok-fresh' };
  const adapter: HarnessAdapter = {
    id: 'fake',
    resumeTier: 'native-token',
    preflight: () => [],
    async start(args, onEvent: (e: AgentEvent) => void): Promise<HarnessSessionRef> {
      starts.push(args.brief);
      onEvent({ kind: 'started', ref });
      onEvent({ kind: 'turn_ended' });
      return ref;
    },
    async deliver(_ref, message): Promise<void> {
      delivers.push(message);
      throw new ResumeUnavailableError('the provider forgot session tok-prior');
    },
    async stop(target): Promise<void> {
      stops.push(target);
    },
  };
  return { adapter, delivers, starts, stops };
}

test('a refused resume falls back to a COLD REPLAY in the same firing — no re-offer cycle', async () => {
  const r = refusingAdapter();
  const ran = await runLoop({ adapter: r.adapter });

  assert.equal(r.delivers.length, 1, 'the resume was attempted');
  assert.equal(r.starts.length, 1, 'and the SAME firing cold-started');

  // The fallback brief is the full replay brief: brief + the same reasons.
  const brief = r.starts[0]!;
  assert.match(brief, /# brief/);
  assert.match(brief, /Your submission for `out` was rejected/);
  assert.match(brief, /the null check is still missing/);

  assert.match(ran.errs.join('\n'), /resume of session tok-prior was refused .* falling back to a cold replay in this same firing/);
});

test('after a refused resume the run still completes, and the rows carry the NEW token', async () => {
  const r = refusingAdapter();
  const ran = await runLoop({ adapter: r.adapter });

  // The dead session is forgotten: the `started` event mints a new record with a
  // new token and its own createdAt, and teardown stops the NEW session — never
  // the one the provider already lost.
  const final = ran.records[ran.records.length - 1]!;
  assert.equal(final.status, 'submitted');
  assert.equal(final.token, 'tok-fresh');
  assert.equal(final.createdAt, 1_000, 'a fresh session, so a fresh birth time');
  assert.deepEqual(r.stops, [{ harness: 'fake', token: 'tok-fresh' }]);
});

test('a NON-resume deliver failure is a failed turn, not a fallback — the hub still decides', async () => {
  const starts: string[] = [];
  const adapter: HarnessAdapter = {
    id: 'fake',
    resumeTier: 'native-token',
    preflight: () => [],
    async start(args): Promise<HarnessSessionRef> {
      starts.push(args.brief);
      return { harness: 'fake', token: 'never' };
    },
    async deliver(): Promise<void> {
      throw new Error('the harness died mid-turn');
    },
    async stop(): Promise<void> {
      /* no-op */
    },
  };

  const ran = await runLoop({ adapter });

  assert.deepEqual(starts, [], 'a plain failure does not silently restart the agent');
  assert.match(ran.errs.join('\n'), /the turn failed \(the harness died mid-turn\) — confirming with the hub/);
  // The hub is still truth: the confirm poll saw the outcome, so this submitted.
  assert.equal(ran.records[ran.records.length - 1]!.status, 'submitted');
});

test('native disconnects keep the exact held assignment and thread across exponential backoff', async () => {
  const ref: HarnessSessionRef = { harness: 'fake', token: 'same-native-thread' };
  const held = rejectedOrder({ reasons: [] });
  let observations = 0;
  let starts = 0;
  let continuations = 0;
  let time = 1_000;
  let expiresAt = 0;
  const adapter: HarnessAdapter = {
    id: 'fake', resumeTier: 'native-token', preflight: () => [],
    async start(args, onEvent) {
      assert.ok(args.streamRecoverySignal);
      starts++;
      onEvent({ kind: 'started', ref });
      throw new HarnessStreamDisconnectedError();
    },
    async deliver() { assert.fail('ordinary deliver would replace the live holder'); },
    async prepareStreamContinuation(target, signal) {
      assert.deepEqual(target, ref);
      assert.equal(signal.aborted, false);
      return async (message) => {
	assert.match(message, /get_order/);
	assert.doesNotMatch(message, /# brief|the null check/);
	assert.ok(time < expiresAt, 'a slow journal write must happen before observing the fresh witness');
	if (++continuations === 1) throw new HarnessStreamDisconnectedError();
      };
    },
    async stop() {},
  };
  const ran = await runLoop({
    adapter,
    prev: null,
    responses: [held, held, held, held, held, rejectedOrder({ claimed: false, outcome: 'green' })],
    now: () => time,
    onSessionRecord: (record) => {
      if (record.status === 'active' && record.updatedAt === time) time += 6_000;
    },
    observeNativeOrder: async (order) => {
      observations++;
      expiresAt = time + 5_000;
      return {
	ok: true, order, step: {} as import('../src/exec/instructions.ts').ResolvedHostedStep,
	packetDigest: 'same-packet', witnessDigest: 'same-inputs', observedAt: time, expiresAt, inputs: [],
      };
    },
  });
  assert.equal(ran.outcome, 'submitted');
  assert.equal(starts, 1);
  assert.equal(continuations, 2);
  assert.equal(observations, 3);
  assert.match(ran.errs.join('\n'), /again in 500ms[\s\S]*again in 1000ms/);
  assert.deepEqual(new Set(ran.records.map(row => row.token)), new Set([ref.token]));
});

test('a changed order while loading provider history blocks continuation', async () => {
  const ref: HarnessSessionRef = { harness: 'fake', token: 'same-native-thread' };
  const held = rejectedOrder({ reasons: [] });
  let packetDigest = 'original';
  let providerTurns = 0;
  const adapter: HarnessAdapter = {
    id: 'fake', resumeTier: 'native-token', preflight: () => [],
    async start(_args, onEvent) {
      onEvent({ kind: 'started', ref });
      throw new HarnessStreamDisconnectedError();
    },
    async deliver() { assert.fail('ordinary deliver would replace the live holder'); },
    async prepareStreamContinuation() {
      await macrotaskSleep();
      packetDigest = 'changed';
      return async () => { providerTurns++; };
    },
    async stop() {},
  };
  const ran = await runLoop({
    adapter,
    prev: null,
    responses: [held],
    observeNativeOrder: async (order) => ({
      ok: true, order, step: {} as import('../src/exec/instructions.ts').ResolvedHostedStep,
      packetDigest, witnessDigest: 'same-inputs', observedAt: 1, expiresAt: 5_001, inputs: [],
    }),
  });
  assert.equal(ran.outcome, 'unverified-consumed');
  assert.equal(providerTurns, 0);
});

// ---- the watermark may never run ahead of the delivery -----------------------
//
// Advancing `deliveredReasonAt` before `deliver` has resolved SWALLOWS the
// feedback permanently: the store would claim the reasons reached a session that
// never conveyed them, the next firing would filter every one of them out
// (`at > watermark`) and cold-start with a BARE brief, and the agent would
// repeat the rejected submission having never learned why it was rejected.

/** An adapter whose `deliver` fails for a NON-resume reason (transport/spawn),
 *  which the loop treats as a failed turn rather than a replay fallback. */
function brokenDeliverAdapter(): HarnessAdapter {
  return {
    id: 'fake',
    resumeTier: 'native-token',
    preflight: () => [],
    async start(): Promise<HarnessSessionRef> {
      throw new Error('start must not be reached on a plain deliver failure');
    },
    async deliver(): Promise<void> {
      throw new Error('the transport died before the message went out');
    },
    async stop(): Promise<void> {
      /* no-op */
    },
  };
}

test('a failed `deliver` leaves the watermark UN-ADVANCED on every row it wrote', async () => {
  const ran = await runLoop({
    adapter: brokenDeliverAdapter(),
    prev: priorSession({ deliveredReasonAt: 100 }),
    responses: [
      rejectedOrder({ reasons: [reason(500, 'first'), reason(900, 'second')] }),
      rejectedOrder({ claimed: false, outcome: 'green' }),
    ],
  });

  assert.ok(ran.records.length > 0);
  for (const r of ran.records) {
    assert.equal(
      r.deliveredReasonAt,
      100,
      'the session never conveyed the reasons, so no row may claim it did',
    );
  }
});

test('and the NEXT firing therefore re-delivers those same reasons instead of cold-starting bare', async () => {
  const REASONS = [reason(500, 'first'), reason(900, 'second')];

  // Firing 1: the resume turn fails on the way out.
  const failed = await runLoop({
    adapter: brokenDeliverAdapter(),
    prev: priorSession({ deliveredReasonAt: 100 }),
    responses: [rejectedOrder({ reasons: REASONS }), rejectedOrder({ claimed: false, outcome: 'green' })],
  });
  const carried = failed.records[failed.records.length - 1]!;

  // Firing 2 reads exactly what firing 1 left on disk — nothing else connects
  // the two processes.
  const adapter = createFakeAdapter({ id: 'fake', token: 'tok-prior' });
  const again = await runLoop({
    adapter,
    prev: carried,
    responses: [rejectedOrder({ reasons: REASONS }), rejectedOrder({ claimed: false, outcome: 'green' })],
  });

  const d = adapter.calls.find((c) => c.kind === 'deliver');
  assert.ok(d !== undefined && d.kind === 'deliver', 'the session is still resumable, so this is a resume');
  assert.match(d.message, /first/, 'the swallowed reasons came back');
  assert.match(d.message, /second/);
  assert.equal(again.records[again.records.length - 1]!.deliveredReasonAt, 900, 'and NOW the watermark advances');
});

// ---- the packet's workdir still wins ------------------------------------------

test('a hub-supplied workdir is the resolved cwd, and it is what the resume is matched against', async () => {
  const adapter = createFakeAdapter({ id: 'fake' });
  await runLoop({
    adapter,
    prev: priorSession({ cwd: '/hub/given' }),
    responses: [
      rejectedOrder({ workdir: '/hub/given' }),
      rejectedOrder({ workdir: '/hub/given', claimed: false, outcome: 'green' }),
    ],
  });

  assert.deepEqual(kinds(adapter), ['deliver', 'stop'], 'matching cwds still resume');
  const d = adapter.calls.find((c) => c.kind === 'deliver');
  assert.ok(d !== undefined && d.kind === 'deliver');
  assert.equal(d.args.cwd, '/hub/given');
});

test('repeated idle-timeout failures mark the session dead, break sticky resume, and let quota-balanced re-evaluate cold', async () => {
  assert.equal(MAX_SESSION_IDLE_TIMEOUTS, 2);
  const timeoutDeliverAdapter: HarnessAdapter = {
    id: 'fake-a',
    resumeTier: 'native-token',
    preflight: () => [],
    async start(): Promise<HarnessSessionRef> {
      throw new Error('start should not be called on resume firing');
    },
    async deliver(): Promise<void> {
      throw new HarnessIdleTimeoutError(300_000);
    },
    async stop(): Promise<void> {
      /* no-op */
    },
  };

  // Firing with prior idleTimeoutCount=1 hits a 2nd idle-timeout failure -> reaches MAX_SESSION_IDLE_TIMEOUTS (2).
  // Even if confirm later observes 'submitted', the pre-confirm row is 'dead' and idleTimeoutCount stays 2.
  const firstBreak = await runLoop({
    adapter: timeoutDeliverAdapter,
    prev: priorSession({ harness: 'fake', idleTimeoutCount: 1 }),
    responses: [
      rejectedOrder({ reasons: [reason(500, 'try again')] }),
      rejectedOrder({ claimed: false, outcome: 'green' }),
    ],
  });
  assert.ok(
    firstBreak.errs.some((line) => line.includes('hit 2 consecutive idle-timeout failure(s) — marking session dead to break sticky resume')),
    `expected sticky-resume break log; got ${JSON.stringify(firstBreak.errs)}`,
  );
  assert.ok(
    firstBreak.records.some((r) => r.status === 'dead' && r.idleTimeoutCount === 2),
    'second idle-timeout must record status=dead with idleTimeoutCount=2 before confirm',
  );
  const carriedRow = firstBreak.records[firstBreak.records.length - 1]!;
  assert.equal(carriedRow.idleTimeoutCount, 2, 'idle-timeout turn must preserve idleTimeoutCount on final row');

  // Next firing with quota-balanced: sticky preferredHarness MUST be ignored and
  // the session MUST cold-start on the higher-scoring candidate ('fake-b'), not resume 'fake-a'.
  const adapterA = createFakeAdapter({ id: 'fake-a', token: 'tok-new-a' });
  const adapterB = createFakeAdapter({ id: 'fake-b', token: 'tok-new-b' });
  const records: SessionRecord[] = [];
  const resolvedHarnesses: string[] = [];
  const now = Date.parse('2026-12-23T12:00:00Z');
  const wedgedRow = priorSession({
    harness: 'fake-a',
    token: 'tok-wedged',
    status: 'submitted',
    idleTimeoutCount: MAX_SESSION_IDLE_TIMEOUTS,
    deliveredReasonAt: 100,
  });
  const baseOrder = rejectedOrder({
    run: 'run2',
    reasons: [reason(500, 'still wedged')],
  });
  baseOrder.order!.capabilities = ['build'];
  baseOrder.order!.crews = ['eng'];
  const doneOrder = rejectedOrder({ run: 'run2', claimed: false, outcome: 'green' });
  doneOrder.order!.capabilities = ['build'];
  doneOrder.order!.crews = ['eng'];

  const loop = createAgentRunLoop({
    hub: mockHub([baseOrder, doneOrder]),
    workflow: 'wf1',
    run: 'run2',
    holder: HOLDER,
    origin: 'https://hub.example',
    account: 'acct-1',
    cwd: CWD,
    loadStep: async (): Promise<NormalizedStepSpec | null> => ({
      step: 'builder',
      brief: TEMPLATE,
      permissions: { extensions: {} },
    }),
    resolveAdapter: (id) => {
      const target = id === 'fake-b' ? adapterB : adapterA;
      resolvedHarnesses.push(target.id);
      return { id: target.id, adapter: target, registered: ['fake-a', 'fake-b'] };
    },
    resolveCrewRosters: () => ({
      ok: true,
      rosters: [
        {
          build: {
            source: 'crew:eng',
            candidates: [
              { harness: 'fake-a', model: 'm-a', effort: 'high' },
              { harness: 'fake-b', model: 'm-b', effort: 'high' },
            ],
          },
        },
      ],
    }),
    harnessAvailable: () => true,
    candidateSelection: { policy: 'quota-balanced', hysteresis: 0.05 },
    readQuotaCache: () => ({
      version: 1,
      pools: {
        'fake-a::default': {
          harness: 'fake-a',
          pool: 'default',
          status: 'ok',
          shortWindow: { remainingFraction: 0.9, resetsAt: now + 3_600_000 },
          longWindow: { remainingFraction: 0.30, resetsAt: now + 5 * 86_400_000 },
          observedAt: now - 5_000,
          source: 'probe',
        },
        'fake-b::default': {
          harness: 'fake-b',
          pool: 'default',
          status: 'ok',
          shortWindow: { remainingFraction: 0.95, resetsAt: now + 3_600_000 },
          longWindow: { remainingFraction: 0.90, resetsAt: now + 5 * 86_400_000 },
          observedAt: now - 5_000,
          source: 'probe',
        },
      },
    }),
    appendSession: (rec) => records.push(rec),
    nextAttempt: () => 2,
    latestSession: () => wedgedRow,
    dirExists: () => true,
    sleep: macrotaskSleep,
    now: () => now,
    out: () => {},
    err: () => {},
  });

  const outcome = await loop.run();
  assert.equal(outcome, 'submitted');
  assert.deepEqual(resolvedHarnesses, ['fake-b'], 'quota-balanced must re-evaluate cold and pick fake-b instead of sticking to wedged fake-a');
  assert.deepEqual(kinds(adapterA), [], 'wedged fake-a must not be resumed or started');
  assert.deepEqual(kinds(adapterB), ['start', 'stop'], 'fresh cold start on fake-b');
  assert.equal(records[records.length - 1]?.idleTimeoutCount, undefined, 'cold start resets idleTimeoutCount');
});

test('a clean resumed turn resets prior idleTimeoutCount back to 0 on submit', async () => {
  const adapter = createFakeAdapter({ id: 'fake', token: 'tok-prior' });
  const ran = await runLoop({
    adapter,
    prev: priorSession({ idleTimeoutCount: 1, status: 'submitted', deliveredReasonAt: 100 }),
    responses: [
      rejectedOrder({ reasons: [reason(500, 'minor fix')] }),
      rejectedOrder({ claimed: false, outcome: 'green' }),
    ],
  });
  assert.equal(ran.outcome, 'submitted');
  assert.deepEqual(kinds(adapter), ['deliver', 'stop'], 'idleTimeoutCount=1 is still resumable (< 2)');
  assert.equal(ran.records[0]?.idleTimeoutCount, 1, 'active resume record carries prior streak before turn completes');
  assert.equal(ran.records[ran.records.length - 1]?.status, 'submitted');
  assert.equal(ran.records[ran.records.length - 1]?.idleTimeoutCount, undefined, 'clean submit resets idleTimeoutCount');
});

test('sessions.jsonl persists valid idleTimeoutCount and skips malformed negative/non-integer values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-session-idle-'));
  try {
    const file = sessionsPath(dir);
    appendSession(file, priorSession({ key: 'k', attempt: 1, idleTimeoutCount: 2, status: 'dead' }));
    const warnings: string[] = [];
    const rows = readSessions(file, { warn: (l) => warnings.push(l) });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.idleTimeoutCount, 2);
    assert.deepEqual(warnings, []);

    const loaded = latestForTask(file, { workflow: 'wf1', step: 'builder', key: 'k' });
    assert.ok(loaded !== null);
    assert.equal(loaded.idleTimeoutCount, 2);

    // Malformed idleTimeoutCount rows (negative, float, string) are skipped without corrupting valid history.
    for (const bad of [-1, 1.5, '2']) {
      appendFileSync(
        file,
        `${JSON.stringify({ ...priorSession({ key: 'k', attempt: 2 }), idleTimeoutCount: bad })}\n`,
        'utf8',
      );
    }
    const readWarnings: string[] = [];
    const validRows = readSessions(file, { warn: (l) => readWarnings.push(l) });
    assert.equal(validRows.length, 1);
    assert.equal(validRows[0]?.attempt, 1);
    assert.equal(validRows[0]?.idleTimeoutCount, 2);
    assert.equal(readWarnings.length, 3);
    assert.ok(readWarnings.every((w) => w.includes('idleTimeoutCount')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- transient no-submit preservation & interrupted continuation resume -----

function routedOrder(o: OrderOpts = {}): GetOrderResponse {
  const res = rejectedOrder({ reasons: [], workdir: CWD, ...o });
  res.order!.capabilities = ['build'];
  res.order!.crews = ['eng'];
  return res;
}

function runRoutedLoop(args: {
  adapter: HarnessAdapter;
  responses: GetOrderResponse[];
  run: string;
  store?: string;
  prev?: SessionRecord | null;
  candidateSelection?: AgentRunLoopOptions['candidateSelection'];
  readQuotaCache?: AgentRunLoopOptions['readQuotaCache'];
  resolveAdapter?: AgentRunLoopOptions['resolveAdapter'];
  resolveCrewRosters?: AgentRunLoopOptions['resolveCrewRosters'];
  now?: () => number;
}): Promise<Ran> {
  const records: SessionRecord[] = [];
  const errs: string[] = [];
  const outs: string[] = [];
  const loop = createAgentRunLoop({
    hub: mockHub(args.responses),
    workflow: 'wf1',
    run: args.run,
    holder: HOLDER,
    origin: 'https://hub.example',
    account: 'acct-1',
    cwd: CWD,
    loadStep: async (): Promise<NormalizedStepSpec | null> => ({
      step: 'builder',
      brief: TEMPLATE,
      permissions: { extensions: {} },
    }),
    resolveAdapter:
      args.resolveAdapter ??
      (() => ({ id: args.adapter.id, adapter: args.adapter, registered: [args.adapter.id] })),
    resolveCrewRosters:
      args.resolveCrewRosters ??
      (() => ({
        ok: true,
        rosters: [
          {
            build: {
              source: 'crew:eng',
              candidates: [{ harness: args.adapter.id, model: 'm-1', effort: 'high' }],
            },
          },
        ],
      })),
    harnessAvailable: () => true,
    ...(args.candidateSelection !== undefined ? { candidateSelection: args.candidateSelection } : {}),
    ...(args.readQuotaCache !== undefined ? { readQuotaCache: args.readQuotaCache } : {}),
    consumedVerifier: async (order) => ({ ok: true as const, order, warnings: [] }),
    appendSession: (rec) => {
      records.push(rec);
      if (args.store !== undefined) appendSession(args.store, rec);
    },
    nextAttempt: (task) => {
      if (args.store === undefined) return 2;
      const prev = latestForTask(args.store, task);
      return prev === null ? 1 : prev.attempt + 1;
    },
    latestSession: (task) =>
      args.store !== undefined
        ? latestForTask(args.store, task)
        : args.prev === undefined
          ? null
          : args.prev,
    dirExists: () => true,
    sleep: macrotaskSleep,
    now: args.now ?? (() => 1_000),
    out: (l) => outs.push(l),
    err: (l) => errs.push(l),
    heartbeatIntervalMs: 60_000,
    confirmIntervalMs: 1,
    submitGraceMs: 0,
  });
  return loop.run().then((outcome) => ({ outcome, records, errs, outs }));
}

test('transient routed no-submit preserves live session as interrupted and next empty-delta firing resumes with continuation prompt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-interrupted-resume-'));
  try {
    const file = sessionsPath(dir);
    // Firing 1: routed turn mints a token and ends with no-submit (clean end).
    const firstAdapter = createFakeAdapter({ id: 'fake', token: 'tok-live-1' });
    const first = await runRoutedLoop({
      adapter: firstAdapter,
      run: 'run1',
      store: file,
      responses: [routedOrder({ run: 'run1' }), routedOrder({ run: 'run1' })],
    });
    assert.equal(first.outcome, 'no-submit');
    assert.equal(first.records[first.records.length - 1]?.status, 'interrupted');
    assert.equal(first.records[first.records.length - 1]?.token, 'tok-live-1');

    // Firing 2: fresh run id, empty reasons (delta.message === ''), resumes tok-live-1 via continuation prompt.
    const secondAdapter = createFakeAdapter({ id: 'fake', token: 'tok-unused' });
    const second = await runRoutedLoop({
      adapter: secondAdapter,
      run: 'run2',
      store: file,
      responses: [
        routedOrder({ run: 'run2' }),
        routedOrder({ run: 'run2', claimed: false, outcome: 'green' }),
      ],
    });
    assert.equal(second.outcome, 'submitted');
    assert.deepEqual(kinds(secondAdapter), ['deliver', 'stop']);
    const d = secondAdapter.calls.find((c) => c.kind === 'deliver');
    assert.ok(d !== undefined && d.kind === 'deliver');
    assert.equal(d.ref.token, 'tok-live-1');
    assert.match(d.message, /get_order/);
    assert.match(d.message, /submit/);
    assert.ok(!d.message.includes('# brief'), 'continuation resume must not re-send the brief');
    assert.ok(
      second.errs.some((line) => line.includes('resuming interrupted session tok-live-1')),
      `expected interrupted resume log; got ${JSON.stringify(second.errs)}`,
    );
    assert.equal(second.records[second.records.length - 1]?.status, 'submitted');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('first HarnessIdleTimeoutError on a routed turn preserves interrupted session with idleTimeoutCount=1 and resumes cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-interrupted-idle-'));
  try {
    const file = sessionsPath(dir);
    const idleOnceAdapter: HarnessAdapter = {
      id: 'fake',
      resumeTier: 'native-token',
      preflight: () => [],
      async start(_args, onEvent): Promise<HarnessSessionRef> {
        const ref = { harness: 'fake', token: 'tok-idle-1' };
        onEvent({ kind: 'started', ref });
        throw new HarnessIdleTimeoutError(300_000);
      },
      async deliver(): Promise<void> {
        /* no-op */
      },
      async stop(): Promise<void> {
        /* no-op */
      },
    };
    const first = await runRoutedLoop({
      adapter: idleOnceAdapter,
      run: 'run1',
      store: file,
      responses: [routedOrder({ run: 'run1' }), routedOrder({ run: 'run1' })],
    });
    assert.equal(first.outcome, 'no-submit');
    const finalRow = first.records[first.records.length - 1]!;
    assert.equal(finalRow.status, 'interrupted');
    assert.equal(finalRow.token, 'tok-idle-1');
    assert.equal(finalRow.idleTimeoutCount, 1);

    const secondAdapter = createFakeAdapter({ id: 'fake', token: 'tok-unused' });
    const second = await runRoutedLoop({
      adapter: secondAdapter,
      run: 'run2',
      store: file,
      responses: [
        routedOrder({ run: 'run2' }),
        routedOrder({ run: 'run2', claimed: false, outcome: 'green' }),
      ],
    });
    assert.equal(second.outcome, 'submitted');
    assert.deepEqual(kinds(secondAdapter), ['deliver', 'stop']);
    assert.equal(second.records[second.records.length - 1]?.idleTimeoutCount, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preserved interrupted session falls back to cold start in the same firing when deliver throws ResumeUnavailableError', async () => {
  const f = refusingAdapter();
  const ran = await runRoutedLoop({
    adapter: f.adapter,
    run: 'run2',
    prev: priorSession({ status: 'interrupted', token: 'tok-gone', run: 'run1' }),
    responses: [
      routedOrder({ run: 'run2' }),
      routedOrder({ run: 'run2', claimed: false, outcome: 'green' }),
    ],
  });
  assert.equal(ran.outcome, 'submitted');
  assert.equal(f.delivers.length, 1);
  assert.match(f.delivers[0]!, /get_order/);
  assert.equal(f.starts.length, 1);
  assert.match(f.starts[0]!, /# brief/);
  assert.equal(ran.records[ran.records.length - 1]?.token, 'tok-fresh');
  assert.equal(ran.records[ran.records.length - 1]?.status, 'submitted');
});

test('preserved interrupted session keeps sticky harness preference under quota-balanced even when delta.message is empty', async () => {
  const adapterA = createFakeAdapter({ id: 'fake-a', token: 'tok-unused-a' });
  const adapterB = createFakeAdapter({ id: 'fake-b', token: 'tok-unused-b' });
  const resolvedHarnesses: string[] = [];
  const now = Date.parse('2026-12-23T12:00:00Z');
  const ran = await runRoutedLoop({
    adapter: adapterA,
    run: 'run2',
    prev: priorSession({ harness: 'fake-a', token: 'tok-sticky-a', status: 'interrupted', run: 'run1' }),
    responses: [
      routedOrder({ run: 'run2' }),
      routedOrder({ run: 'run2', claimed: false, outcome: 'green' }),
    ],
    candidateSelection: { policy: 'quota-balanced', hysteresis: 0.05 },
    readQuotaCache: () => ({
      version: 1,
      pools: {
        'fake-a::default': {
          harness: 'fake-a',
          pool: 'default',
          status: 'ok',
          shortWindow: { remainingFraction: 0.9, resetsAt: now + 3_600_000 },
          longWindow: { remainingFraction: 0.4, resetsAt: now + 5 * 86_400_000 },
          observedAt: now - 5_000,
          source: 'probe',
        },
        'fake-b::default': {
          harness: 'fake-b',
          pool: 'default',
          status: 'ok',
          shortWindow: { remainingFraction: 0.95, resetsAt: now + 3_600_000 },
          longWindow: { remainingFraction: 0.9, resetsAt: now + 5 * 86_400_000 },
          observedAt: now - 5_000,
          source: 'probe',
        },
      },
    }),
    resolveAdapter: (id) => {
      const target = id === 'fake-b' ? adapterB : adapterA;
      resolvedHarnesses.push(target.id);
      return { id: target.id, adapter: target, registered: ['fake-a', 'fake-b'] };
    },
    resolveCrewRosters: () => ({
      ok: true,
      rosters: [
        {
          build: {
            source: 'crew:eng',
            candidates: [
              { harness: 'fake-a', model: 'm-a', effort: 'high' },
              { harness: 'fake-b', model: 'm-b', effort: 'high' },
            ],
          },
        },
      ],
    }),
    now: () => now,
  });
  assert.equal(ran.outcome, 'submitted');
  assert.deepEqual(resolvedHarnesses, ['fake-a']);
  assert.deepEqual(kinds(adapterA), ['deliver', 'stop']);
  assert.deepEqual(kinds(adapterB), []);
});

test('non-transient no-submit cases (unrouted, auth failure, 2nd idle timeout, ResumeUnavailable) still mark dead', async () => {
  // (a) Unrouted (capability-silent) no-submit marks dead.
  const unroutedAdapter = createFakeAdapter({ id: 'fake', token: 'tok-unrouted' });
  const unrouted = await runLoop({
    adapter: unroutedAdapter,
    prev: null,
    responses: [rejectedOrder({ reasons: [] }), rejectedOrder({ reasons: [] })],
  });
  assert.equal(unrouted.outcome, 'no-submit');
  assert.equal(unrouted.records[unrouted.records.length - 1]?.status, 'dead');

  // (b) Terminal authentication failure on a routed turn marks dead.
  const authFailAdapter: HarnessAdapter = {
    id: 'fake',
    resumeTier: 'native-token',
    preflight: () => [],
    async start(_args, onEvent): Promise<HarnessSessionRef> {
      const ref = { harness: 'fake', token: 'tok-auth' };
      onEvent({ kind: 'started', ref });
      throw new HarnessTurnError('authentication', true, '401 Unauthorized');
    },
    async deliver(): Promise<void> {},
    async stop(): Promise<void> {},
  };
  const authRan = await runRoutedLoop({
    adapter: authFailAdapter,
    run: 'run1',
    responses: [routedOrder({ run: 'run1' }), routedOrder({ run: 'run1' })],
  });
  assert.equal(authRan.outcome, 'no-submit');
  assert.equal(authRan.records[authRan.records.length - 1]?.status, 'dead');

  // (c) 2nd consecutive HarnessIdleTimeoutError on a routed turn marks dead.
  const idleBreakAdapter: HarnessAdapter = {
    id: 'fake',
    resumeTier: 'native-token',
    preflight: () => [],
    async start(): Promise<HarnessSessionRef> {
      throw new Error('start should not be called');
    },
    async deliver(): Promise<void> {
      throw new HarnessIdleTimeoutError(300_000);
    },
    async stop(): Promise<void> {},
  };
  const idleBreak = await runRoutedLoop({
    adapter: idleBreakAdapter,
    run: 'run2',
    prev: priorSession({ status: 'interrupted', token: 'tok-idle-break', idleTimeoutCount: 1, run: 'run1' }),
    responses: [routedOrder({ run: 'run2' }), routedOrder({ run: 'run2' })],
  });
  assert.equal(idleBreak.outcome, 'no-submit');
  assert.equal(idleBreak.records[idleBreak.records.length - 1]?.status, 'dead');
  assert.equal(idleBreak.records[idleBreak.records.length - 1]?.idleTimeoutCount, 2);

  // (d) ResumeUnavailableError during start (no live token preserved) marks dead.
  const unavailableAdapter: HarnessAdapter = {
    id: 'fake',
    resumeTier: 'native-token',
    preflight: () => [],
    async start(_args, onEvent): Promise<HarnessSessionRef> {
      const ref = { harness: 'fake', token: 'tok-unavail' };
      onEvent({ kind: 'started', ref });
      throw new ResumeUnavailableError('session expired');
    },
    async deliver(): Promise<void> {},
    async stop(): Promise<void> {},
  };
  const unavailRan = await runRoutedLoop({
    adapter: unavailableAdapter,
    run: 'run1',
    responses: [routedOrder({ run: 'run1' }), routedOrder({ run: 'run1' })],
  });
  assert.equal(unavailRan.outcome, 'no-submit');
  assert.equal(unavailRan.records[unavailRan.records.length - 1]?.status, 'dead');
});

// ---- upstream consumed input fingerprint continuity (Wave 3) -----------------

test('sessions.jsonl persists normalized consumedFingerprint, allows legacy omission, and skips malformed values', () => {
  const normalized = normalizeConsumedFingerprint({ z: 2, a: 1, m: 0 });
  assert.deepEqual(normalized, { a: 1, m: 0, z: 2 });
  assert.deepEqual(Object.keys(normalized!), ['a', 'm', 'z'], 'keys are sorted in code-point order');

  const zeroNormalized = normalizeConsumedFingerprint({ plan: -0 });
  assert.ok(zeroNormalized !== undefined);
  assert.equal(Object.is(zeroNormalized['plan'], 0), true, '-0 is normalized to +0');

  const protoInput = JSON.parse('{"__proto__":1,"plan":3}') as unknown;
  const protoNormalized = normalizeConsumedFingerprint(protoInput);
  assert.ok(protoNormalized !== undefined);
  assert.equal(Object.getPrototypeOf(protoNormalized), Object.prototype);
  assert.equal(Object.prototype.hasOwnProperty.call(protoNormalized, '__proto__'), true);
  assert.deepEqual(Object.keys(protoNormalized), ['__proto__', 'plan']);
  assert.equal(({} as Record<string, unknown>)['polluted'], undefined);

  const dir = mkdtempSync(join(tmpdir(), 'owenloop-session-fp-'));
  try {
    const file = sessionsPath(dir);
    appendSession(file, priorSession({ key: 'legacy', attempt: 1, status: 'submitted' }));
    appendSession(
      file,
      priorSession({
        key: 'k',
        attempt: 1,
        status: 'submitted',
        consumedFingerprint: normalized,
      }),
    );

    const warnings: string[] = [];
    const rows = readSessions(file, { warn: (l) => warnings.push(l) });
    assert.deepEqual(warnings, []);
    assert.equal(rows.length, 2);
    assert.equal(rows[0]?.consumedFingerprint, undefined, 'legacy rows without consumedFingerprint read cleanly');
    assert.deepEqual(rows[1]?.consumedFingerprint, { a: 1, m: 0, z: 2 });

    const loaded = latestForTask(file, { workflow: 'wf1', step: 'builder', key: 'k' });
    assert.ok(loaded !== null);
    assert.deepEqual(loaded.consumedFingerprint, { a: 1, m: 0, z: 2 });

    // Malformed consumedFingerprint rows are skipped with warnings naming the field.
    const malformedValues: unknown[] = [null, ['plan'], 'bad', { '': 1 }, { plan: -1 }, { plan: 1.5 }, { plan: '5' }];
    for (const bad of malformedValues) {
      appendFileSync(
        file,
        `${JSON.stringify({ ...priorSession({ key: 'k', attempt: 2 }), consumedFingerprint: bad })}\n`,
        'utf8',
      );
    }

    const badWarnings: string[] = [];
    const validRows = readSessions(file, { warn: (l) => badWarnings.push(l) });
    assert.equal(validRows.length, 2);
    assert.equal(badWarnings.length, malformedValues.length);
    assert.ok(badWarnings.every((w) => w.includes('consumedFingerprint')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cold start persists code-point-sorted consumedFingerprint from packet onto session records', async () => {
  const adapter = createFakeAdapter({ id: 'fake', token: 'tok-fresh-sorted' });
  const ran = await runLoop({
    adapter,
    prev: null,
    responses: [
      rejectedOrder({ reasons: [], consumedFingerprint: { research: 2, plan: 4, docsPlan: 1 } }),
      rejectedOrder({ reasons: [], claimed: false, outcome: 'green' }),
    ],
  });

  assert.equal(ran.outcome, 'submitted');
  assert.deepEqual(kinds(adapter), ['start', 'stop']);
  assert.ok(ran.records.length > 0);
  for (const r of ran.records) {
    assert.deepEqual(r.consumedFingerprint, { docsPlan: 1, plan: 4, research: 2 });
    assert.deepEqual(Object.keys(r.consumedFingerprint!), ['docsPlan', 'plan', 'research']);
  }
});

test('live session with empty delta resumes when single upstream consumedFingerprint advances', async () => {
  const adapter = createFakeAdapter({ id: 'fake', token: 'tok-unused' });
  const ran = await runLoop({
    adapter,
    prev: priorSession({ status: 'submitted', consumedFingerprint: { plan: 4 } }),
    responses: [
      rejectedOrder({ reasons: [], consumedFingerprint: { plan: 5 } }),
      rejectedOrder({ reasons: [], claimed: false, outcome: 'green' }),
    ],
  });

  assert.equal(ran.outcome, 'submitted');
  assert.deepEqual(kinds(adapter), ['deliver', 'stop'], 'must resume via deliver, never start');
  const d = adapter.calls.find((c) => c.kind === 'deliver');
  assert.ok(d !== undefined && d.kind === 'deliver');
  assert.deepEqual(d.ref, { harness: 'fake', token: 'tok-prior' });
  assert.equal(
    d.message,
    'Upstream input(s) updated: plan (v4 -> v5). Call get_order to inspect the updated inputs and continue from your existing workspace state without resetting or amending previously published commits.',
  );
  assert.ok(!d.message.includes('# brief'), 'resume must not re-send the brief');
  assert.match(ran.errs.join('\n'), /resuming session tok-prior .* after 1 upstream input update \(no brief re-sent\)/);
  assert.match(ran.outs.join('\n'), /attempt 2, resume\)/);
  assert.deepEqual(ran.records[ran.records.length - 1]?.consumedFingerprint, { plan: 5 });
});

test('multi-path consumedFingerprint changes format deterministically with version bumps, additions, and removals', async () => {
  const adapter = createFakeAdapter({ id: 'fake', token: 'tok-unused' });
  const ran = await runLoop({
    adapter,
    prev: priorSession({
      status: 'submitted',
      consumedFingerprint: { research: 2, obsolete: 1, plan: 4 },
    }),
    responses: [
      rejectedOrder({
        reasons: [],
        consumedFingerprint: { plan: 5, research: 2, docsPlan: 1 },
      }),
      rejectedOrder({ reasons: [], claimed: false, outcome: 'green' }),
    ],
  });

  assert.equal(ran.outcome, 'submitted');
  assert.deepEqual(kinds(adapter), ['deliver', 'stop']);
  const d = adapter.calls.find((c) => c.kind === 'deliver');
  assert.ok(d !== undefined && d.kind === 'deliver');
  assert.equal(
    d.message,
    'Upstream input(s) updated: docsPlan (added v1), obsolete (removed v1), plan (v4 -> v5). Call get_order to inspect the updated inputs and continue from your existing workspace state without resetting or amending previously published commits.',
  );
  assert.match(ran.errs.join('\n'), /after 3 upstream input updates \(no brief re-sent\)/);
  assert.deepEqual(ran.records[ran.records.length - 1]?.consumedFingerprint, {
    docsPlan: 1,
    plan: 5,
    research: 2,
  });
});

test('real sessions.jsonl two-firing flow resumes across fresh run ids when upstream consumedFingerprint changes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-upstream-resume-'));
  const store = sessionsPath(dir);
  try {
    // Firing 1: cold start with plan v4 and research v1.
    const first = createFakeAdapter({ id: 'fake', token: 'tok-upstream-1' });
    const one = await runLoop({
      adapter: first,
      store,
      run: 'run1',
      responses: [
        rejectedOrder({ run: 'run1', reasons: [], consumedFingerprint: { research: 1, plan: 4 } }),
        rejectedOrder({ run: 'run1', reasons: [], claimed: false, outcome: 'green' }),
      ],
    });
    assert.equal(one.outcome, 'submitted');
    assert.deepEqual(kinds(first), ['start', 'stop']);
    assert.deepEqual(
      latestForTask(store, { workflow: 'wf1', step: 'builder', key: 'k' })?.consumedFingerprint,
      { plan: 4, research: 1 },
    );

    // Firing 2: fresh run id, empty reasons, plan updated v4 -> v5.
    const second = createFakeAdapter({ id: 'fake', token: 'tok-upstream-2' });
    const two = await runLoop({
      adapter: second,
      store,
      run: 'run2',
      responses: [
        rejectedOrder({ run: 'run2', reasons: [], consumedFingerprint: { plan: 5, research: 1 } }),
        rejectedOrder({ run: 'run2', reasons: [], claimed: false, outcome: 'green' }),
      ],
    });
    assert.equal(two.outcome, 'submitted');
    assert.deepEqual(kinds(second), ['deliver', 'stop']);
    const d = second.calls.find((c) => c.kind === 'deliver');
    assert.ok(d !== undefined && d.kind === 'deliver');
    assert.deepEqual(d.ref, { harness: 'fake', token: 'tok-upstream-1' });
    assert.match(d.message, /Upstream input\(s\) updated: plan \(v4 -> v5\)\./);
    assert.ok(!d.message.includes('# brief'));
    assert.deepEqual(
      latestForTask(store, { workflow: 'wf1', step: 'builder', key: 'k' })?.consumedFingerprint,
      { plan: 5, research: 1 },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('quota-balanced keeps sticky harness on upstream consumedFingerprint change and re-evaluates cold when identical', async () => {
  const now = Date.parse('2026-12-23T12:00:00Z');
  const quotaCache = () => ({
    version: 1 as const,
    pools: {
      'fake-a::default': {
        harness: 'fake-a',
        pool: 'default',
        status: 'ok' as const,
        shortWindow: { remainingFraction: 0.9, resetsAt: now + 3_600_000 },
        longWindow: { remainingFraction: 0.4, resetsAt: now + 5 * 86_400_000 },
        observedAt: now - 5_000,
        source: 'probe' as const,
      },
      'fake-b::default': {
        harness: 'fake-b',
        pool: 'default',
        status: 'ok' as const,
        shortWindow: { remainingFraction: 0.95, resetsAt: now + 3_600_000 },
        longWindow: { remainingFraction: 0.9, resetsAt: now + 5 * 86_400_000 },
        observedAt: now - 5_000,
        source: 'probe' as const,
      },
    },
  });
  const rosters = () => ({
    ok: true as const,
    rosters: [
      {
        build: {
          source: 'crew:eng',
          candidates: [
            { harness: 'fake-a', model: 'm-a', effort: 'high' },
            { harness: 'fake-b', model: 'm-b', effort: 'high' },
          ],
        },
      },
    ],
  });

  // (a) Upstream input changed -> sticky preference keeps fake-a and resumes.
  const adapterA1 = createFakeAdapter({ id: 'fake-a', token: 'tok-unused-a1' });
  const adapterB1 = createFakeAdapter({ id: 'fake-b', token: 'tok-unused-b1' });
  const resolved1: string[] = [];
  const stickyRan = await runRoutedLoop({
    adapter: adapterA1,
    run: 'run2',
    prev: priorSession({
      harness: 'fake-a',
      token: 'tok-sticky-fp',
      status: 'submitted',
      run: 'run1',
      consumedFingerprint: { plan: 4 },
    }),
    responses: [
      routedOrder({ run: 'run2', consumedFingerprint: { plan: 5 } }),
      routedOrder({ run: 'run2', claimed: false, outcome: 'green' }),
    ],
    candidateSelection: { policy: 'quota-balanced', hysteresis: 0.05 },
    readQuotaCache: quotaCache,
    resolveAdapter: (id) => {
      const target = id === 'fake-b' ? adapterB1 : adapterA1;
      resolved1.push(target.id);
      return { id: target.id, adapter: target, registered: ['fake-a', 'fake-b'] };
    },
    resolveCrewRosters: rosters,
    now: () => now,
  });
  assert.equal(stickyRan.outcome, 'submitted');
  assert.deepEqual(resolved1, ['fake-a']);
  assert.deepEqual(kinds(adapterA1), ['deliver', 'stop']);
  assert.deepEqual(kinds(adapterB1), []);

  // (b) Identical consumedFingerprint -> no stickiness; quota-balanced picks higher-quota fake-b cold.
  const adapterA2 = createFakeAdapter({ id: 'fake-a', token: 'tok-unused-a2' });
  const adapterB2 = createFakeAdapter({ id: 'fake-b', token: 'tok-fresh-b2' });
  const resolved2: string[] = [];
  const coldRan = await runRoutedLoop({
    adapter: adapterA2,
    run: 'run3',
    prev: priorSession({
      harness: 'fake-a',
      token: 'tok-sticky-fp',
      status: 'submitted',
      run: 'run2',
      consumedFingerprint: { plan: 5 },
    }),
    responses: [
      routedOrder({ run: 'run3', consumedFingerprint: { plan: 5 } }),
      routedOrder({ run: 'run3', claimed: false, outcome: 'green' }),
    ],
    candidateSelection: { policy: 'quota-balanced', hysteresis: 0.05 },
    readQuotaCache: quotaCache,
    resolveAdapter: (id) => {
      const target = id === 'fake-b' ? adapterB2 : adapterA2;
      resolved2.push(target.id);
      return { id: target.id, adapter: target, registered: ['fake-a', 'fake-b'] };
    },
    resolveCrewRosters: rosters,
    now: () => now,
  });
  assert.equal(coldRan.outcome, 'submitted');
  assert.deepEqual(resolved2, ['fake-b']);
  assert.deepEqual(kinds(adapterA2), []);
  assert.deepEqual(kinds(adapterB2), ['start', 'stop']);
});

test('consumedFingerprint watermark stays at prior value on pre-deliver active row and advances after deliver resolves', async () => {
  const ran = await runLoop({
    prev: priorSession({ status: 'submitted', consumedFingerprint: { plan: 4 } }),
    responses: [
      rejectedOrder({ reasons: [], consumedFingerprint: { plan: 5 } }),
      rejectedOrder({ reasons: [], claimed: false, outcome: 'green' }),
    ],
  });

  assert.deepEqual(ran.records.map((r) => r.status), ['active', 'turn-ended', 'submitted']);
  assert.deepEqual(ran.records[0]?.consumedFingerprint, { plan: 4 }, 'pre-deliver active row keeps prior fingerprint');
  assert.deepEqual(ran.records[1]?.consumedFingerprint, { plan: 5 }, 'post-deliver turn-ended advances fingerprint');
  assert.deepEqual(ran.records[2]?.consumedFingerprint, { plan: 5 }, 'submitted row carries updated fingerprint');
});

test('failed deliver without submit leaves consumedFingerprint un-advanced so next firing re-delivers upstream update', async () => {
  // Firing 1: routed upstream-change resume fails transport delivery and does not submit.
  const failed = await runRoutedLoop({
    adapter: brokenDeliverAdapter(),
    run: 'run2',
    prev: priorSession({ status: 'submitted', run: 'run1', consumedFingerprint: { plan: 4 } }),
    responses: [
      routedOrder({ run: 'run2', consumedFingerprint: { plan: 5 } }),
      routedOrder({ run: 'run2', consumedFingerprint: { plan: 5 } }),
    ],
  });
  assert.equal(failed.outcome, 'no-submit');
  assert.ok(failed.records.length > 0);
  for (const r of failed.records) {
    assert.deepEqual(
      r.consumedFingerprint,
      { plan: 4 },
      'no row may advance consumedFingerprint when deliver failed without submit',
    );
  }
  const carried = failed.records[failed.records.length - 1]!;
  assert.equal(carried.status, 'interrupted');

  // Firing 2: reads carried row from firing 1 -> re-delivers plan (v4 -> v5) and advances on submit.
  const adapter = createFakeAdapter({ id: 'fake', token: 'tok-unused' });
  const recovered = await runRoutedLoop({
    adapter,
    run: 'run3',
    prev: carried,
    responses: [
      routedOrder({ run: 'run3', consumedFingerprint: { plan: 5 } }),
      routedOrder({ run: 'run3', claimed: false, outcome: 'green' }),
    ],
  });
  assert.equal(recovered.outcome, 'submitted');
  assert.deepEqual(kinds(adapter), ['deliver', 'stop']);
  const d = adapter.calls.find((c) => c.kind === 'deliver');
  assert.ok(d !== undefined && d.kind === 'deliver');
  assert.match(d.message, /Upstream input\(s\) updated: plan \(v4 -> v5\)\./);
  assert.deepEqual(recovered.records[recovered.records.length - 1]?.consumedFingerprint, { plan: 5 });
});

test('mid-turn lease completion during in-flight deliver advances consumedFingerprint on submitted row', async () => {
  let resolveDeliver: (() => void) | undefined;
  let signalDeliverStarted: (() => void) | undefined;
  let deliverResolved = false;
  let observedSubmittedBeforeDeliver = false;
  const deliverStarted = new Promise<void>((r) => {
    signalDeliverStarted = r;
  });
  const adapter: HarnessAdapter = {
    id: 'fake',
    resumeTier: 'native-token',
    preflight: () => [],
    async start(): Promise<HarnessSessionRef> {
      throw new Error('start must not be called on resume');
    },
    async deliver(): Promise<void> {
      signalDeliverStarted?.();
      await new Promise<void>((r) => {
        resolveDeliver = r;
      });
      deliverResolved = true;
    },
    async stop(): Promise<void> {
      // Intentionally leave deliver() pending so chooseTurn() cannot run markDelivered()
      // ahead of the mid-turn record('submitted') transition.
    },
  };

  const initialResponse = rejectedOrder({ reasons: [], consumedFingerprint: { plan: 5 } });
  try {
    const ran = await runLoop({
      adapter,
      prev: priorSession({ status: 'submitted', consumedFingerprint: { plan: 4 } }),
      onSessionRecord: (record) => {
        if (record.status === 'submitted') {
          assert.equal(deliverResolved, false, 'deliver() must still be in flight when submitted is recorded');
          assert.deepEqual(record.consumedFingerprint, { plan: 5 });
          observedSubmittedBeforeDeliver = true;
        }
      },
      leaseFactory: (leaseOpts) => ({
        async run() {
          leaseOpts.onOrder?.(initialResponse);
          await deliverStarted;
          return 'completed' as const;
        },
        stop() {},
      }),
    });

    assert.equal(deliverResolved, false, 'deliver() remained pending until after runLoop settled');
    assert.equal(observedSubmittedBeforeDeliver, true);
    assert.equal(ran.outcome, 'submitted');
    assert.deepEqual(ran.records.map((r) => r.status), ['active', 'submitted']);
    assert.deepEqual(ran.records[0]?.consumedFingerprint, { plan: 4 }, 'pre-deliver active row carries prior fingerprint');
    assert.deepEqual(
      ran.records[1]?.consumedFingerprint,
      { plan: 5 },
      'mid-turn submitted row must advance consumedFingerprint even before deliver resolves',
    );
  } finally {
    resolveDeliver?.();
  }
});

test('non-resume deliver failure followed by hub-confirmed or lease-confirmed submit still advances consumedFingerprint', async () => {
  // (a) deliver() throws (markDelivered() never runs), then confirm poll observes hub outcome 'submitted'.
  const hubConfirmed = await runLoop({
    adapter: brokenDeliverAdapter(),
    prev: priorSession({ status: 'submitted', deliveredReasonAt: 100, consumedFingerprint: { plan: 4 } }),
    responses: [
      rejectedOrder({ reasons: [], consumedFingerprint: { plan: 5 } }),
      rejectedOrder({ reasons: [], claimed: false, outcome: 'green' }),
    ],
  });

  assert.equal(hubConfirmed.outcome, 'submitted');
  assert.match(hubConfirmed.outs.join('\n'), /submitted \(confirmed by the hub\)/);
  assert.deepEqual(hubConfirmed.records.map((r) => r.status), ['active', 'turn-ended', 'submitted']);
  assert.deepEqual(hubConfirmed.records[0]?.consumedFingerprint, { plan: 4 }, 'pre-deliver active keeps prior fingerprint');
  assert.deepEqual(hubConfirmed.records[1]?.consumedFingerprint, { plan: 4 }, 'turn-ended after failed deliver keeps prior fingerprint');
  assert.deepEqual(
    hubConfirmed.records[2]?.consumedFingerprint,
    { plan: 5 },
    'hub-confirmed submitted advances consumedFingerprint even though deliver threw',
  );

  // (b) deliver() throws (markDelivered() never runs), then lease reports 'completed' during confirm phase.
  let signalTurnEnded: (() => void) | undefined;
  const turnEndedRecorded = new Promise<void>((r) => {
    signalTurnEnded = r;
  });
  const stillHeld = rejectedOrder({ reasons: [], consumedFingerprint: { plan: 5 } });
  const leaseConfirmed = await runLoop({
    adapter: brokenDeliverAdapter(),
    prev: priorSession({ status: 'submitted', consumedFingerprint: { plan: 4 } }),
    responses: [stillHeld, stillHeld],
    onSessionRecord: (record) => {
      if (record.status === 'turn-ended') signalTurnEnded?.();
    },
    leaseFactory: (leaseOpts) => ({
      async run() {
        leaseOpts.onOrder?.(stillHeld);
        await turnEndedRecorded;
        return 'completed' as const;
      },
      stop() {},
    }),
  });

  assert.equal(leaseConfirmed.outcome, 'submitted');
  assert.match(leaseConfirmed.outs.join('\n'), /submitted \(the lease loop observed the hub outcome\)/);
  assert.deepEqual(leaseConfirmed.records.map((r) => r.status), ['active', 'turn-ended', 'submitted']);
  assert.deepEqual(leaseConfirmed.records[0]?.consumedFingerprint, { plan: 4 });
  assert.deepEqual(leaseConfirmed.records[1]?.consumedFingerprint, { plan: 4 });
  assert.deepEqual(
    leaseConfirmed.records[2]?.consumedFingerprint,
    { plan: 5 },
    'lease-confirmed submitted during confirm advances consumedFingerprint even though deliver threw',
  );
});

test('combined rejection + upstream change and interrupted + upstream change deliver both messages without brief', async () => {
  // (a) Rejection feedback + upstream input change.
  const rejAdapter = createFakeAdapter({ id: 'fake', token: 'tok-unused-rej' });
  const rejRan = await runLoop({
    adapter: rejAdapter,
    prev: priorSession({ status: 'submitted', deliveredReasonAt: 100, consumedFingerprint: { plan: 4 } }),
    responses: [
      rejectedOrder({
        reasons: [reason(500, 'handle empty input')],
        consumedFingerprint: { plan: 5 },
      }),
      rejectedOrder({ claimed: false, outcome: 'green' }),
    ],
  });
  assert.equal(rejRan.outcome, 'submitted');
  assert.deepEqual(kinds(rejAdapter), ['deliver', 'stop']);
  const dRej = rejAdapter.calls.find((c) => c.kind === 'deliver');
  assert.ok(dRej !== undefined && dRej.kind === 'deliver');
  assert.match(dRej.message, /Your submission for `out` was rejected/);
  assert.match(dRej.message, /handle empty input/);
  assert.match(dRej.message, /Upstream input\(s\) updated: plan \(v4 -> v5\)\./);
  assert.ok(!dRej.message.includes('# brief'));

  // (b) Interrupted prior session + upstream input change.
  const intAdapter = createFakeAdapter({ id: 'fake', token: 'tok-unused-int' });
  const intRan = await runLoop({
    adapter: intAdapter,
    prev: priorSession({ status: 'interrupted', consumedFingerprint: { plan: 4 } }),
    responses: [
      rejectedOrder({ reasons: [], consumedFingerprint: { plan: 5 } }),
      rejectedOrder({ reasons: [], claimed: false, outcome: 'green' }),
    ],
  });
  assert.equal(intRan.outcome, 'submitted');
  assert.deepEqual(kinds(intAdapter), ['deliver', 'stop']);
  const dInt = intAdapter.calls.find((c) => c.kind === 'deliver');
  assert.ok(dInt !== undefined && dInt.kind === 'deliver');
  assert.match(dInt.message, /Upstream input\(s\) updated: plan \(v4 -> v5\)\./);
  assert.match(dInt.message, /Your previous turn ended before submitting/);
  assert.ok(!dInt.message.includes('# brief'));
});

test('identical or absent consumedFingerprint with empty delta and non-interrupted status still cold-starts', async () => {
  const cases: Array<{ name: string; prev: SessionRecord; packetFp?: Record<string, number>; expectedFp?: Record<string, number> }> = [
    {
      name: 'identical fingerprint on submitted prior session',
      prev: priorSession({ status: 'submitted', consumedFingerprint: { plan: 4 } }),
      packetFp: { plan: 4 },
      expectedFp: { plan: 4 },
    },
    {
      name: 'identical fingerprint on turn-ended prior session',
      prev: priorSession({ status: 'turn-ended', consumedFingerprint: { plan: 4 } }),
      packetFp: { plan: 4 },
      expectedFp: { plan: 4 },
    },
    {
      name: 'legacy prior session without consumedFingerprint',
      prev: priorSession({ status: 'submitted' }),
      packetFp: { plan: 5 },
      expectedFp: { plan: 5 },
    },
    {
      name: 'packet without consumedFingerprint',
      prev: priorSession({ status: 'submitted', consumedFingerprint: { plan: 4 } }),
      packetFp: undefined,
      expectedFp: undefined,
    },
  ];

  for (const c of cases) {
    const adapter = createFakeAdapter({ id: 'fake', token: 'tok-cold' });
    const ran = await runLoop({
      adapter,
      prev: c.prev,
      responses: [
        rejectedOrder({
          reasons: [],
          ...(c.packetFp !== undefined ? { consumedFingerprint: c.packetFp } : {}),
        }),
        rejectedOrder({ reasons: [], claimed: false, outcome: 'green' }),
      ],
    });
    assert.equal(ran.outcome, 'submitted', c.name);
    assert.deepEqual(kinds(adapter), ['start', 'stop'], `expected cold start for: ${c.name}`);
    assert.match(ran.outs.join('\n'), /attempt 2, cold start\)/, c.name);
    assert.deepEqual(ran.records[ran.records.length - 1]?.consumedFingerprint, c.expectedFp, c.name);
  }
});

test('safety preconditions still force cold start even when consumedFingerprint changed', async () => {
  const safetyCases: Array<{ name: string; opts: RunOpts }> = [
    {
      name: 'prev.status === dead',
      opts: { prev: priorSession({ status: 'dead', consumedFingerprint: { plan: 4 } }) },
    },
    {
      name: 'prev.cwd !== recordCwd',
      opts: { prev: priorSession({ status: 'submitted', cwd: '/other/workspace', consumedFingerprint: { plan: 4 } }) },
    },
    {
      name: 'dirExists(prev.cwd) === false',
      opts: {
        prev: priorSession({ status: 'submitted', consumedFingerprint: { plan: 4 } }),
        dirExists: () => false,
      },
    },
    {
      name: 'prev.harness !== resolution.id',
      opts: { prev: priorSession({ status: 'submitted', harness: 'other-harness', consumedFingerprint: { plan: 4 } }) },
    },
    {
      name: 'prev.token === empty',
      opts: { prev: priorSession({ status: 'submitted', token: '', consumedFingerprint: { plan: 4 } }) },
    },
    {
      name: 'resumeTier === replay',
      opts: {
        prev: priorSession({ status: 'submitted', consumedFingerprint: { plan: 4 } }),
        resumeTier: 'replay',
      },
    },
    {
      name: 'prev.idleTimeoutCount >= MAX_SESSION_IDLE_TIMEOUTS',
      opts: {
        prev: priorSession({
          status: 'submitted',
          idleTimeoutCount: MAX_SESSION_IDLE_TIMEOUTS,
          consumedFingerprint: { plan: 4 },
        }),
      },
    },
  ];

  for (const sc of safetyCases) {
    const adapter = createFakeAdapter({ id: 'fake', token: 'tok-fresh-safety' });
    const ran = await runLoop({
      ...sc.opts,
      adapter,
      responses: [
        rejectedOrder({ reasons: [], consumedFingerprint: { plan: 5 } }),
        rejectedOrder({ reasons: [], claimed: false, outcome: 'green' }),
      ],
    });
    assert.equal(ran.outcome, 'submitted', sc.name);
    assert.deepEqual(kinds(adapter), ['start', 'stop'], `must cold-start when ${sc.name}`);
    assert.deepEqual(ran.records[ran.records.length - 1]?.consumedFingerprint, { plan: 5 }, sc.name);
  }
});

test('ResumeUnavailableError during upstream-change resume falls back to same-firing cold start with updated consumedFingerprint', async () => {
  const f = refusingAdapter();
  const ran = await runLoop({
    adapter: f.adapter,
    prev: priorSession({ status: 'submitted', consumedFingerprint: { plan: 4 } }),
    responses: [
      rejectedOrder({ reasons: [], consumedFingerprint: { plan: 5 } }),
      rejectedOrder({ reasons: [], claimed: false, outcome: 'green' }),
    ],
  });

  assert.equal(ran.outcome, 'submitted');
  assert.equal(f.delivers.length, 1, 'upstream-change resume was attempted');
  assert.match(f.delivers[0]!, /Upstream input\(s\) updated: plan \(v4 -> v5\)\./);
  assert.equal(f.starts.length, 1, 'same-firing cold fallback ran');
  assert.match(f.starts[0]!, /# brief/);

  const final = ran.records[ran.records.length - 1]!;
  assert.equal(final.status, 'submitted');
  assert.equal(final.token, 'tok-fresh');
  assert.deepEqual(final.consumedFingerprint, { plan: 5 });
  const freshActive = ran.records.find((r) => r.status === 'active' && r.token === 'tok-fresh');
  assert.ok(freshActive !== undefined);
  assert.deepEqual(freshActive.consumedFingerprint, { plan: 5 });
});
