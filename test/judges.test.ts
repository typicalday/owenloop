/**
 * §24 — artifact judges (see docs/design.md §24). End-to-end engine
 * coverage for the `judges:` feature: a producer step's `produces` entry
 * declares one or more judges; the producer's `green` commit lands the
 * artifact `submitted` instead of `green`; each judge is a synthesized
 * StepDef that fires through the *normal* eligibility/claim/order pipeline
 * (§7.1) and renders its verdict via the existing `green`/`reject` verbs
 * against the judged stem (Q2).
 *
 * Fixture: `researcher` produces `report`, gated by two judges —
 * `completeness` and `rigor` — mirroring the proposal's §5 example.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Engine } from '../src/engine.ts';
import { openStore } from '../src/store.ts';
import type { Store } from '../src/store.ts';
import type { ArtifactData, JudgeDef, WorkflowDef } from '../src/types.ts';
import { DefError, buildDef, hashDef, validateDef } from '../src/defs.ts';
import { modelCheck } from '../src/model.ts';

// ---- fixture def ---------------------------------------------------------------

function researcherDef(opts: { maxAttempts?: number } = {}): WorkflowDef {
  return buildDef({
    name: 'researcherDef',
    inputs: [{ name: 'question', seedOwed: true }],
    steps: [
      {
        name: 'researcher',
        consumes: ['question'],
        produces: [
          {
            name: 'report',
            judges: [
              { name: 'completeness', body: 'evaluate completeness' },
              { name: 'rigor', body: 'evaluate rigor' },
            ],
          },
        ],
        maxAttempts: opts.maxAttempts ?? 3,
      },
    ],
  });
}

function scopedResearcherDef(mixed = false): WorkflowDef {
  return buildDef({
    name: mixed ? 'mixedScopedResearcherDef' : 'scopedResearcherDef',
    modifiers: ['express', 'standard', 'deep'],
    inputs: [{ name: 'question', seedOwed: true }],
    steps: [{
      name: 'researcher',
      consumes: ['question'],
      capabilities: ['review-rigor'],
      produces: [{
	name: 'report',
	judges: [
	  ...(mixed ? [{ name: 'reviewer', body: 'review every delivery' }] : []),
	  { name: 'evidence', body: 'check evidence', modifiers: ['deep'] },
	  { name: 'rigor', body: 'check rigor', modifiers: ['deep'] },
	],
      }],
    }],
  });
}

function researcherWithInputsJudgeDef(): WorkflowDef {
  return buildDef({
    name: 'researcherInputsJudgeDef',
    inputs: [{ name: 'question', seedOwed: true }],
    steps: [
      {
        name: 'researcher',
        consumes: ['question'],
        produces: [
          {
            name: 'report',
            judges: [
              { name: 'completeness', body: 'evaluate completeness', inputs: true },
            ],
          },
        ],
      },
    ],
  });
}

function researcherWithPolicyDef(): WorkflowDef {
  return buildDef({
    name: 'researcherPolicyDef',
    inputs: [{ name: 'question', seedOwed: true }],
    steps: [
      {
	name: 'researcher',
	consumes: ['question'],
	produces: [
	  {
	    name: 'report',
	    judges: [
	      { name: 'completeness', body: 'evaluate completeness', inputs: true, model: 'judge-model' },
	      { name: 'rigor', body: 'evaluate rigor' },
	    ],
	  },
	],
	x: {
	  harness: { id: 'claude-code', tools: [], model: 'producer-bag-model' },
	  vendor: { nested: { enabled: true }, labels: ['restricted'] },
	},
      },
    ],
  });
}

// ---- harness ----------------------------------------------------------------

function makeEngine(defs: WorkflowDef[]): { engine: Engine; store: Store } {
  const store = openStore(':memory:');
  const byName = new Map(defs.map((d) => [d.name, d]));
  const engine = new Engine(store, (name) => {
    const d = byName.get(name);
    if (!d) throw new Error(`no def: ${name}`);
    return d;
  });
  return { engine, store };
}

function getArt(store: Store, wf: string, path: string): ArtifactData | undefined {
  return store.getArtifact(wf, path);
}

// ---- defs sanity: synthesis shape --------------------------------------------

test('judges: buildDef synthesizes one StepDef per judge, validateDef is clean', () => {
  const d = researcherDef();
  const judgeSteps = d.steps.filter((s) => s.judges !== undefined);
  assert.equal(judgeSteps.length, 2);
  assert.deepEqual(
    judgeSteps.map((s) => s.name).sort(),
    ['researcher.report.judges.completeness', 'researcher.report.judges.rigor'],
  );
  for (const s of judgeSteps) {
    assert.equal(s.judges, 'report');
    assert.deepEqual(s.produces, []);
    assert.ok(s.consumes.some((c) => c.stem === 'report'), 'judge step must consume the judged stem');
    assert.equal('x' in s, false, 'an absent producer x carrier must stay absent on synthesized judges');
  }
  const errors = validateDef(d);
  assert.deepEqual(errors, []);
});

test('judges: modifier-scoped panels only gate their exact stored workflow modifier', () => {
  const d = scopedResearcherDef();
  const evidence = d.steps.find((step) => step.name.endsWith('.evidence'))!;
  assert.deepEqual(d.steps[0]!.produces[0]!.judges?.[0]?.modifiers, ['deep']);
  assert.deepEqual(evidence.judgeModifiers, ['deep']);

  for (const modifier of ['express', 'standard']) {
    const { engine, store } = makeEngine([d]);
    const wf = engine.createInstance(d.name, { modifier, provide: { question: { text: modifier } } });
    const producer = engine.tick(wf).orders[0]!;
    assert.equal(engine.green(wf, producer.run, 'report', { text: modifier }).outcome, 'green');
    engine.close(wf, producer.run);
    assert.equal(store.getArtifact(wf, 'report')?.acceptance, 'green');
    assert.deepEqual(engine.tick(wf).orders, []);
    assert.deepEqual(engine.status(wf).pending, []);
  }

  const { engine, store } = makeEngine([d]);
  const wf = engine.createInstance(d.name, { modifier: 'deep', provide: { question: { text: 'deep' } } });
  const producer = engine.tick(wf).orders[0]!;
  assert.equal(engine.green(wf, producer.run, 'report', { text: 'deep' }).outcome, 'submitted');
  engine.close(wf, producer.run);
  assert.deepEqual(engine.status(wf).pending[0]?.pendingJudges, ['evidence', 'rigor']);
  const judges = engine.tick(wf).orders.filter((order) => order.step.includes('.judges.'));
  assert.deepEqual(judges.map((order) => order.step.split('.').at(-1)).sort(), ['evidence', 'rigor']);
  assert.deepEqual(judges[0]!.capabilities, ['review-rigor:deep']);
  assert.equal(engine.green(wf, judges.find((order) => order.step.endsWith('.evidence'))!.run, 'report', {}).outcome, 'approved');
  assert.equal(engine.green(wf, judges.find((order) => order.step.endsWith('.rigor'))!.run, 'report', {}).outcome, 'green');
  assert.equal(store.getArtifact(wf, 'report')?.acceptance, 'green');

  for (const modifier of ['express', 'standard', 'deep']) {
    const report = modelCheck(d, { modifier, assumeProvided: true });
    assert.equal(report.completable, true, `${modifier} variant is completable`);
    assert.deepEqual(report.deadlocks, [], `${modifier} variant has no deadlocks`);
    assert.deepEqual(report.stuck, [], `${modifier} variant has no stuck states`);
    for (const step of d.steps.filter((candidate) => candidate.judges).map((candidate) => candidate.name)) {
      if (modifier !== 'deep') {
	assert.ok(!report.structurallyDeadSteps.includes(step));
	assert.ok(!report.unreachedSteps.includes(step));
      }
    }
  }
});

test('judges: a mixed panel requires its unconditional judge but rejects inactive scoped verdicts', () => {
  const d = scopedResearcherDef(true);
  const { engine, store } = makeEngine([d]);
  const wf = engine.createInstance(d.name, { modifier: 'standard', provide: { question: { text: 'standard' } } });
  const producer = engine.tick(wf).orders[0]!;
  assert.equal(engine.green(wf, producer.run, 'report', { text: 'standard' }).outcome, 'submitted');
  engine.close(wf, producer.run);
  assert.deepEqual(engine.status(wf).pending[0]?.pendingJudges, ['reviewer']);
  assert.equal(engine.reject(wf, 'report', 'researcher.report.judges.evidence', 'stale verdict').outcome, 'born-rejected');
  assert.deepEqual(store.getArtifact(wf, 'report')?.approvals, undefined);
  const reviewer = engine.tick(wf).orders.find((order) => order.step.endsWith('.reviewer'))!;
  assert.equal(engine.green(wf, reviewer.run, 'report', {}).outcome, 'green');

  const deep = makeEngine([d]);
  const deepWf = deep.engine.createInstance(d.name, { modifier: 'deep', provide: { question: { text: 'deep' } } });
  const deepProducer = deep.engine.tick(deepWf).orders[0]!;
  assert.equal(deep.engine.green(deepWf, deepProducer.run, 'report', { text: 'deep' }).outcome, 'submitted');
  deep.engine.close(deepWf, deepProducer.run);
  const deepJudges = deep.engine.tick(deepWf).orders.filter((order) => order.step.includes('.judges.'));
  assert.deepEqual(
    deepJudges.map((order) => order.step.split('.').at(-1)).sort(),
    ['evidence', 'reviewer', 'rigor'],
    'deep activates both the unconditional and scoped panel members',
  );
  assert.equal(deep.engine.green(deepWf, deepJudges.find((order) => order.step.endsWith('.reviewer'))!.run, 'report', {}).outcome, 'approved');
  assert.equal(deep.engine.green(deepWf, deepJudges.find((order) => order.step.endsWith('.evidence'))!.run, 'report', {}).outcome, 'approved');
  assert.equal(deep.engine.green(deepWf, deepJudges.find((order) => order.step.endsWith('.rigor'))!.run, 'report', {}).outcome, 'green');
  assert.equal(deep.store.getArtifact(deepWf, 'report')?.acceptance, 'green');
});

test('judges: a modifier rebind invalidates deep judge work before the rebuilt standard submission', () => {
  const d = buildDef({
    name: 'reboundScopedJudgeDef',
    modifiers: ['standard', 'deep'],
    inputs: [{ name: 'question', seedOwed: true }],
    steps: [
      {
	name: 'choose',
	consumes: ['question'],
	produces: [{ name: 'selection', bind: 'modifier' }],
      },
      {
	name: 'researcher',
	consumes: ['selection'],
	produces: [{ name: 'report', judges: [{ name: 'evidence', body: 'check evidence', modifiers: ['deep'] }] }],
      },
    ],
  });
  assert.deepEqual(validateDef(d), []);
  const { engine, store } = makeEngine([d]);
  const wf = engine.createInstance(d.name, { modifier: 'deep', provide: { question: { text: 'why' } } });

  const initialBind = engine.tick(wf).orders.find((order) => order.step === 'choose')!;
  assert.equal(engine.green(wf, initialBind.run, 'selection', { modifier: 'deep' }).outcome, 'green');
  engine.close(wf, initialBind.run);
  const initialProducer = engine.tick(wf).orders.find((order) => order.step === 'researcher')!;
  assert.equal(engine.green(wf, initialProducer.run, 'report', { text: 'deep draft' }).outcome, 'submitted');
  engine.close(wf, initialProducer.run);
  const staleJudge = engine.tick(wf).orders.find((order) => order.step.endsWith('.evidence'))!;

  assert.equal(engine.reject(wf, 'selection', 'human', 'rebind the route').outcome, 'rejected');
  const rebound = engine.tick(wf).orders.find((order) => order.step === 'choose')!;
  assert.equal(engine.green(wf, rebound.run, 'selection', { modifier: 'standard' }).outcome, 'green');
  engine.close(wf, rebound.run);
  assert.equal(store.getWorkflow(wf)?.modifier, 'standard');

  const rebuiltProducer = engine.tick(wf).orders.find((order) => order.step === 'researcher')!;
  assert.equal(engine.green(wf, rebuiltProducer.run, 'report', { text: 'standard draft' }).outcome, 'green');
  engine.close(wf, rebuiltProducer.run);
  const before = getArt(store, wf, 'report')!;
  const beforeCounters = {
    version: before.version,
    schemaRejects: before.schemaRejects,
    judgmentRejects: before.judgmentRejects,
    approvals: before.approvals,
  };

  assert.equal(engine.green(wf, staleJudge.run, 'report', {}).outcome, 'born-rejected');
  const after = getArt(store, wf, 'report')!;
  assert.equal(after.acceptance, 'green');
  assert.deepEqual(
    {
      version: after.version,
      schemaRejects: after.schemaRejects,
      judgmentRejects: after.judgmentRejects,
      approvals: after.approvals,
    },
    beforeCounters,
    'an invalidated deep verdict cannot mutate the rebuilt standard artifact',
  );
});

test('judges: scoped panels stay pinned when a definition is republished', () => {
  const original = buildDef({
    name: 'republishedScopedJudgeDef',
    modifiers: ['standard', 'deep'],
    inputs: [{ name: 'question', seedOwed: true }],
    steps: [{
      name: 'researcher',
      consumes: ['question'],
      produces: [{ name: 'report', judges: [{ name: 'evidence', body: 'check evidence', modifiers: ['deep'] }] }],
    }],
  });
  const republished = buildDef({
    name: 'republishedScopedJudgeDef',
    modifiers: ['standard', 'deep'],
    inputs: [{ name: 'question', seedOwed: true }],
    steps: [{
      name: 'researcher',
      consumes: ['question'],
      produces: [{ name: 'report', judges: [{ name: 'evidence', body: 'check evidence', modifiers: ['standard'] }] }],
    }],
  });
  const store = openStore(':memory:');
  const byName = new Map([[original.name, original]]);
  const engine = new Engine(store, (name) => byName.get(name)!);
  const pinned = engine.createInstance(original.name, { modifier: 'deep', provide: { question: { text: 'old' } } });
  byName.set(original.name, republished);

  const oldProducer = engine.tick(pinned).orders.find((order) => order.step === 'researcher')!;
  assert.equal(engine.green(pinned, oldProducer.run, 'report', { text: 'old' }).outcome, 'submitted');
  engine.close(pinned, oldProducer.run);
  assert.ok(engine.tick(pinned).orders.some((order) => order.step.endsWith('.evidence')), 'the pinned deep panel remains active');
  assert.equal(store.getWorkflow(pinned)?.defHash, hashDef(original));

  const fresh = engine.createInstance(original.name, { modifier: 'deep', provide: { question: { text: 'new' } } });
  const newProducer = engine.tick(fresh).orders.find((order) => order.step === 'researcher')!;
  assert.equal(engine.green(fresh, newProducer.run, 'report', { text: 'new' }).outcome, 'green');
  engine.close(fresh, newProducer.run);
  assert.deepEqual(engine.tick(fresh).orders, [], 'the republished standard-only panel is inactive for a new deep instance');
  assert.equal(store.getWorkflow(fresh)?.defHash, hashDef(republished));
});

test('judges: scoped inactive judges mark terminal immediately, while active judges defer terminal until approval', () => {
  const d = buildDef({
    name: 'scopedTerminalJudgeDef',
    modifiers: ['standard', 'deep'],
    inputs: [{ name: 'question', seedOwed: true }],
    steps: [{
      name: 'researcher',
      consumes: ['question'],
      produces: [{ name: 'report', judges: [{ name: 'evidence', body: 'check evidence', modifiers: ['deep'] }] }],
      terminal: true,
    }],
  });

  const standard = makeEngine([d]);
  const standardWf = standard.engine.createInstance(d.name, { modifier: 'standard', provide: { question: { text: 'standard' } } });
  const standardProducer = standard.engine.tick(standardWf).orders[0]!;
  assert.equal(standard.engine.green(standardWf, standardProducer.run, 'report', {}).outcome, 'green');
  assert.equal(standard.store.getArtifact(standardWf, 'report')?.terminal, true, 'no active judge means terminal commits with the producer');

  const deep = makeEngine([d]);
  const deepWf = deep.engine.createInstance(d.name, { modifier: 'deep', provide: { question: { text: 'deep' } } });
  const deepProducer = deep.engine.tick(deepWf).orders[0]!;
  assert.equal(deep.engine.green(deepWf, deepProducer.run, 'report', {}).outcome, 'submitted');
  assert.notEqual(deep.store.getArtifact(deepWf, 'report')?.terminal, true, 'the active panel holds terminal marking');
  deep.engine.close(deepWf, deepProducer.run);
  const judge = deep.engine.tick(deepWf).orders.find((order) => order.step.endsWith('.evidence'))!;
  assert.equal(deep.engine.green(deepWf, judge.run, 'report', {}).outcome, 'green');
  assert.equal(deep.store.getArtifact(deepWf, 'report')?.terminal, true, 'the final active approval marks terminal');
});

test('judges: synthesized steps inherit independent deep clones of the complete producer x carrier', () => {
  const d = researcherWithPolicyDef();
  const producer = d.steps.find((s) => s.name === 'researcher')!;
  const completeness = d.steps.find((s) => s.name.endsWith('.completeness'))!;
  const rigor = d.steps.find((s) => s.name.endsWith('.rigor'))!;
  const expected = {
    harness: { id: 'claude-code', tools: [], model: 'producer-bag-model' },
    vendor: { nested: { enabled: true }, labels: ['restricted'] },
  };

  assert.deepEqual(producer.x, expected);
  assert.deepEqual(completeness.x, expected);
  assert.deepEqual(rigor.x, expected);
  assert.notStrictEqual(completeness.x, producer.x);
  assert.notStrictEqual(rigor.x, producer.x);
  assert.notStrictEqual(completeness.x, rigor.x);

  const producerHarness = producer.x!['harness'] as { tools: string[] };
  const completenessHarness = completeness.x!['harness'] as { tools: string[]; model: string };
  const rigorHarness = rigor.x!['harness'] as { tools: string[] };
  assert.notStrictEqual(completenessHarness, producerHarness);
  assert.notStrictEqual(rigorHarness, producerHarness);
  assert.notStrictEqual(completenessHarness, rigorHarness);

  producerHarness.tools.push('Bash');
  assert.deepEqual(completenessHarness.tools, []);
  assert.deepEqual(rigorHarness.tools, []);

  completenessHarness.model = 'mutated-completeness-model';
  assert.equal((producer.x!['harness'] as { model: string }).model, 'producer-bag-model');
  assert.equal((rigor.x!['harness'] as { model: string }).model, 'producer-bag-model');

  ((rigor.x!['vendor'] as { nested: { enabled: boolean } }).nested).enabled = false;
  assert.equal(((producer.x!['vendor'] as { nested: { enabled: boolean } }).nested).enabled, true);
  assert.equal(((completeness.x!['vendor'] as { nested: { enabled: boolean } }).nested).enabled, true);
});

test('judges: input-aware synthesis keeps judged artifact first and producer inputs canonical', () => {
  const d = researcherWithPolicyDef();
  const completeness = d.steps.find((s) => s.name.endsWith('.completeness'))!;
  assert.deepEqual(completeness.consumes.map((consume) => consume.stem), ['report', 'question']);
  assert.equal(completeness.model, 'judge-model', 'the judge first-class model remains on the synthesized step');
  assert.equal(
    ((completeness.x!['harness'] as Record<string, unknown>)['model']),
    'producer-bag-model',
    'the inherited opaque bag remains complete for runtime precedence handling',
  );
});

test('judges: generated and persisted judge orders carry the inherited x carrier', () => {
  const d = researcherWithPolicyDef();
  const { engine, store } = makeEngine([d]);
  const wf = engine.createInstance('researcherPolicyDef', { provide: { question: { text: 'why' } } });

  const producerOrder = engine.tick(wf).orders.find((order) => order.step === 'researcher')!;
  engine.green(wf, producerOrder.run, 'report', { sections: ['a'] });
  engine.close(wf, producerOrder.run);

  const judgeOrder = engine.tick(wf).orders.find((order) => order.step.endsWith('.completeness'))!;
  assert.deepEqual(judgeOrder.x, {
    harness: { id: 'claude-code', tools: [], model: 'producer-bag-model' },
    vendor: { nested: { enabled: true }, labels: ['restricted'] },
  });
  assert.equal(judgeOrder.model, 'judge-model');
  assert.deepEqual(store.getRun(judgeOrder.run)?.order, judgeOrder);
});

// ---- (a) all-approve → green --------------------------------------------------

test('judges: (a) producer commit lands submitted; both judges approve → green', () => {
  const { engine, store } = makeEngine([researcherDef()]);
  const wf = engine.createInstance('researcherDef', { provide: { question: { text: 'why' } } });

  const tick1 = engine.tick(wf);
  assert.equal(tick1.orders.length, 1, 'only the researcher should be eligible pre-submission');
  const researchRun = tick1.orders[0]!.run;
  const res = engine.green(wf, researchRun, 'report', { sections: ['intro'] });
  assert.equal(res.outcome, 'submitted');
  engine.close(wf, researchRun);

  const submitted = getArt(store, wf, 'report');
  assert.equal(submitted?.acceptance, 'submitted');
  assert.equal(submitted?.version, 1);

  const status1 = engine.status(wf);
  assert.equal(status1.done, false, 'submitted must count as outstanding, not done');
  assert.equal(status1.pending.length, 1);
  assert.deepEqual(status1.pending[0]!.pendingJudges.sort(), ['completeness', 'rigor']);

  const tick2 = engine.tick(wf);
  const judgeOrders = tick2.orders.filter((o) => o.step.includes('.judges.'));
  assert.equal(judgeOrders.length, 2, 'both judges should be eligible on a submitted report');

  const completenessOrder = judgeOrders.find((o) => o.step.endsWith('.completeness'))!;
  const rigorOrder = judgeOrders.find((o) => o.step.endsWith('.rigor'))!;
  assert.deepEqual(completenessOrder.outputs, ['report']);
  // Reference mode (WP-B1): the order never mirrors the lifecycle state on
  // owes[] — the artifact row still reads `submitted`, and the judge's
  // authored body resolves through the instruction boundary instead.
  assert.equal(getArt(store, wf, 'report')?.acceptance, 'submitted');

  // First judge approves — ledger records one slot, artifact stays submitted.
  const r1 = engine.green(wf, completenessOrder.run, 'report', {});
  assert.equal(r1.outcome, 'approved');
  engine.close(wf, completenessOrder.run);
  assert.equal(getArt(store, wf, 'report')?.acceptance, 'submitted');
  assert.deepEqual(getArt(store, wf, 'report')?.approvals, { completeness: 1 });

  // Second judge approves — all declared judges have now signed → green.
  const r2 = engine.green(wf, rigorOrder.run, 'report', {});
  assert.equal(r2.outcome, 'green');
  engine.close(wf, rigorOrder.run);

  const finalArt = getArt(store, wf, 'report');
  assert.equal(finalArt?.acceptance, 'green');
  assert.deepEqual(finalArt?.approvals, { completeness: 1, rigor: 1 });

  const history = store.getArtifactHistory(wf, 'report');
  const lifecycle = history?.versions[0]?.events.filter((event) => event.action === 'judge-approved');
  assert.deepEqual(lifecycle?.map((event) => event.actor).sort(), ['completeness', 'rigor'],
    'both the partial and final multi-judge approvals are attributed to their judge');

  const status2 = engine.status(wf);
  assert.equal(status2.done, true);
  assert.equal(status2.pending.length, 0);
});

// ---- (b) one-reject → rebuild → resubmit → re-judge, ledger cleared ----------

test('judges: (b) a single reject wins immediately; rebuild clears the ledger for re-judging', () => {
  const { engine, store } = makeEngine([researcherDef()]);
  const wf = engine.createInstance('researcherDef', { provide: { question: { text: 'why' } } });

  const run1 = engine.tick(wf).orders[0]!.run;
  engine.green(wf, run1, 'report', { sections: [] });
  engine.close(wf, run1);

  const tick2 = engine.tick(wf);
  const judgeOrders = tick2.orders.filter((o) => o.step.includes('.judges.'));
  const completenessOrder = judgeOrders.find((o) => o.step.endsWith('.completeness'))!;
  const rigorOrder = judgeOrders.find((o) => o.step.endsWith('.rigor'))!;

  // rigor approves first (ledger gets a partial entry)...
  engine.green(wf, rigorOrder.run, 'report', {});
  engine.close(wf, rigorOrder.run);
  assert.deepEqual(getArt(store, wf, 'report')?.approvals, { rigor: 1 });

  // ...then completeness rejects — wins immediately, regardless of rigor's sign-off.
  engine.reject(wf, 'report', completenessOrder.step, 'missing citations');
  engine.close(wf, completenessOrder.run);

  const rejected = getArt(store, wf, 'report');
  assert.equal(rejected?.acceptance, 'rejected');
  assert.equal(rejected?.judgmentRejects, 1);
  assert.equal(rejected?.approvals, undefined, 'ledger must be cleared on reject');

  // Producer re-arms and rebuilds.
  const tick3 = engine.tick(wf);
  const researchOrder2 = tick3.orders.find((o) => o.step === 'researcher');
  assert.ok(researchOrder2 !== undefined, 'researcher must be re-armed after a judge reject');
  const res2 = engine.green(wf, researchOrder2!.run, 'report', { sections: ['intro', 'body'] });
  assert.equal(res2.outcome, 'submitted');
  engine.close(wf, researchOrder2!.run);

  const resubmitted = getArt(store, wf, 'report');
  assert.equal(resubmitted?.acceptance, 'submitted');
  assert.equal(resubmitted?.version, 2);
  assert.equal(resubmitted?.approvals, undefined, 'fresh submission starts with no approvals');

  // Both judges must re-fire on the new version — including rigor, which already
  // approved v1 but has not signed v2.
  const tick4 = engine.tick(wf);
  const judgeOrders2 = tick4.orders.filter((o) => o.step.includes('.judges.'));
  assert.equal(judgeOrders2.length, 2, 'both judges re-fire on the fresh submission');
});

// ---- (c) stall at maxAttempts -------------------------------------------------

test('judges: (c) repeated judge rejects stall the producer at maxAttempts', () => {
  const { engine, store } = makeEngine([researcherDef({ maxAttempts: 2 })]);
  const wf = engine.createInstance('researcherDef', { provide: { question: { text: 'why' } } });

  for (let i = 0; i < 2; i++) {
    const run = engine.tick(wf).orders.find((o) => o.step === 'researcher')!.run;
    engine.green(wf, run, 'report', { sections: [] });
    engine.close(wf, run);
    const judgeOrder = engine.tick(wf).orders.find((o) => o.step.endsWith('.completeness'))!;
    engine.reject(wf, 'report', judgeOrder.step, 'still missing citations');
    engine.close(wf, judgeOrder.run);
  }

  const art = getArt(store, wf, 'report');
  assert.equal(art?.acceptance, 'rejected');
  assert.equal(art?.judgmentRejects, 2);

  // Stalled: researcher must not be re-armed a third time.
  const tick = engine.tick(wf);
  assert.ok(tick.orders.every((o) => o.step !== 'researcher'), 'producer must be stalled, not re-armed');

  const status = engine.status(wf);
  assert.ok(status.debts.some((d) => d.path === 'report'), 'stalled report should surface as a debt');
});

// ---- (d) cascade discard without a strike -------------------------------------

test('judges: (d) an input-move cascade discards a submitted verdict without bumping judgmentRejects', () => {
  const { engine, store } = makeEngine([researcherDef()]);
  const wf = engine.createInstance('researcherDef', { provide: { question: { text: 'v1' } } });

  const run1 = engine.tick(wf).orders[0]!.run;
  engine.green(wf, run1, 'report', { sections: ['a'] });
  engine.close(wf, run1);
  assert.equal(getArt(store, wf, 'report')?.acceptance, 'submitted');

  // The question input moves (re-provided) while report is submitted and un-judged.
  engine.provideInput(wf, 'question', { text: 'v2' });

  const moved = getArt(store, wf, 'report');
  assert.equal(moved?.acceptance, 'rejected', 'cascade reject re-arms the producer');
  assert.equal(moved?.judgmentRejects, 0, 'a cascade discard is not a quality verdict — no strike');

  const tick = engine.tick(wf);
  assert.ok(tick.orders.some((o) => o.step === 'researcher'), 'producer re-arms after the cascade');
});

// ---- (e) §4.6 stale-verdict race: resubmit while a judge order is in flight --

test('judges: (e) a stale judge verdict against a resubmitted version is born-rejected', () => {
  const { engine, store } = makeEngine([researcherDef()]);
  const wf = engine.createInstance('researcherDef', { provide: { question: { text: 'why' } } });

  const run1 = engine.tick(wf).orders[0]!.run;
  engine.green(wf, run1, 'report', { sections: ['a'] });
  engine.close(wf, run1);

  // Claim the completeness judge order against v1 (fingerprints v1).
  const tick2 = engine.tick(wf);
  const completenessOrder = tick2.orders.find((o) => o.step.endsWith('.completeness'))!;

  // Meanwhile, a human bypasses and greens report directly (moves it off `submitted`).
  const humanRes = engine.green(wf, 'human', 'report', { sections: ['a', 'b'] });
  assert.equal(humanRes.outcome, 'green');
  assert.equal(getArt(store, wf, 'report')?.version, 2);

  // The stale judge order's verdict arrives late — must be refused, not applied.
  const staleRes = engine.green(wf, completenessOrder.run, 'report', {});
  assert.equal(staleRes.outcome, 'born-rejected');

  // report is untouched by the stale verdict — still green at v2.
  const art = getArt(store, wf, 'report');
  assert.equal(art?.acceptance, 'green');
  assert.equal(art?.version, 2);
});

// ---- (e2) §4.6 stale-verdict race: sibling judge already settled it ----------

test('judges: (e2) a stale judge verdict against an artifact another judge already rejected is born-rejected', () => {
  const { engine, store } = makeEngine([researcherDef()]);
  const wf = engine.createInstance('researcherDef', { provide: { question: { text: 'why' } } });

  const run1 = engine.tick(wf).orders[0]!.run;
  engine.green(wf, run1, 'report', { sections: ['a'] });
  engine.close(wf, run1);

  const tick2 = engine.tick(wf);
  const completenessOrder = tick2.orders.find((o) => o.step.endsWith('.completeness'))!;
  const rigorOrder = tick2.orders.find((o) => o.step.endsWith('.rigor'))!;

  // rigor rejects first — report leaves `submitted`.
  engine.reject(wf, 'report', rigorOrder.step, 'not rigorous');
  engine.close(wf, rigorOrder.run);
  assert.equal(getArt(store, wf, 'report')?.acceptance, 'rejected');

  // completeness's in-flight verdict for the same (now-stale) submission arrives late.
  const staleRes = engine.green(wf, completenessOrder.run, 'report', {});
  assert.equal(staleRes.outcome, 'born-rejected');

  // Only one strike recorded — the sibling's stale verdict must not double-count.
  assert.equal(getArt(store, wf, 'report')?.judgmentRejects, 1);
});

// ---- (e3) §4.6 stale-verdict race: a stale judge REJECT (not approve) ---------

test('judges: (e3) a stale judge reject against a resubmitted version is born-rejected, not corrupting v2', () => {
  const { engine, store } = makeEngine([researcherDef()]);
  const wf = engine.createInstance('researcherDef', { provide: { question: { text: 'why' } } });

  const run1 = engine.tick(wf).orders[0]!.run;
  engine.green(wf, run1, 'report', { sections: ['a'] });
  engine.close(wf, run1);

  // Claim the completeness judge order against v1 (fingerprints v1).
  const tick2 = engine.tick(wf);
  const completenessOrder = tick2.orders.find((o) => o.step.endsWith('.completeness'))!;
  const rigorOrder = tick2.orders.find((o) => o.step.endsWith('.rigor'))!;

  // A sibling judge (rigor) rejects v1 first — report leaves `submitted`, one strike.
  engine.reject(wf, 'report', rigorOrder.step, 'not rigorous');
  engine.close(wf, rigorOrder.run);
  assert.equal(getArt(store, wf, 'report')?.acceptance, 'rejected');
  assert.equal(getArt(store, wf, 'report')?.judgmentRejects, 1);

  // Producer rebuilds and resubmits — a fresh v2, ledger cleared.
  const researchOrder2 = engine.tick(wf).orders.find((o) => o.step === 'researcher')!;
  engine.green(wf, researchOrder2.run, 'report', { sections: ['a', 'b'] });
  engine.close(wf, researchOrder2.run);
  const v2 = getArt(store, wf, 'report');
  assert.equal(v2?.acceptance, 'submitted');
  assert.equal(v2?.version, 2);

  // A second judge round claims fresh orders against v2 — get a partial approval
  // recorded on v2's ledger before the stale v1 verdict arrives.
  const tick3 = engine.tick(wf);
  const rigorOrder2 = tick3.orders.find((o) => o.step.endsWith('.rigor'))!;
  engine.green(wf, rigorOrder2.run, 'report', {});
  engine.close(wf, rigorOrder2.run);
  assert.deepEqual(getArt(store, wf, 'report')?.approvals, { rigor: 2 });

  // The completeness judge's stale v1 order — still holding its lease from before
  // the rebuild — finally renders its (late) reject verdict. Must be refused
  // (born-rejected), not applied to the unrelated newer v2 submission.
  const staleRejectRes = engine.reject(wf, 'report', completenessOrder.step, 'stale: missing citations (v1)');
  assert.equal(staleRejectRes.outcome, 'born-rejected');

  // v2 is untouched by the stale reject: still submitted at v2, one strike total
  // (not double-bumped), and the in-progress approval ledger survives intact.
  const art = getArt(store, wf, 'report');
  assert.equal(art?.acceptance, 'submitted', 'v2 must not be re-rejected by the stale v1 verdict');
  assert.equal(art?.version, 2);
  assert.equal(art?.judgmentRejects, 1, 'the stale reject must not double-bump judgmentRejects');
  assert.deepEqual(art?.approvals, { rigor: 2 }, 'v2\'s in-progress approval ledger must survive intact');

  // The stale judge order's lease was released (not left dangling): a fresh
  // completeness order should be claimable on the next tick.
  const tick4 = engine.tick(wf);
  const refiredCompleteness = tick4.orders.find((o) => o.step === completenessOrder.step);
  assert.ok(refiredCompleteness !== undefined, 'the stale judge order releases its lease and can re-fire');
  assert.notEqual(refiredCompleteness!.run, completenessOrder.run);
});

// ---- (f) dead judge order reaped, re-fired, no judgmentRejects bump ----------

test('judges: (f) a dead judge order is reaped and re-fired without a judgmentRejects strike', () => {
  const { engine, store } = makeEngine([researcherDef()]);
  const wf = engine.createInstance('researcherDef', { provide: { question: { text: 'why' } } });

  const run1 = engine.tick(wf).orders[0]!.run;
  engine.green(wf, run1, 'report', { sections: ['a'] });
  engine.close(wf, run1);

  const tick2 = engine.tick(wf);
  const completenessOrder = tick2.orders.find((o) => o.step.endsWith('.completeness'))!;
  // Never verdict — simulate an order that dies (crash/timeout): force the TTL
  // to have elapsed by ticking with a far-future clock so reap() strands it.
  const farFuture = Date.now() + 3 * 60 * 60 * 1000; // > default 2h reapTtlMs
  // tick() does maintain → reap → eligible → claim in one pass (§7.1's pipeline),
  // so the stranded order is reaped AND re-claimed within this same tick.
  const tick3 = engine.tick(wf, { now: farFuture });
  assert.ok(tick3.reaped >= 1, 'the stranded completeness order should be reaped');

  const art = getArt(store, wf, 'report');
  assert.equal(art?.acceptance, 'submitted', 'the artifact stays submitted — no verdict was rendered');
  assert.equal(art?.judgmentRejects, 0, 'an order failure is not a judge reject (§4.10)');

  // The judge must be re-eligible and re-claimed in that same reap-and-retry tick.
  const refired = tick3.orders.find((o) => o.step === completenessOrder.step);
  assert.ok(refired !== undefined, 'the judge should re-fire after being reaped');
  assert.notEqual(refired!.run, completenessOrder.run, 'the reaped order gets a fresh run id');
});

// ---- (g) human green bypasses pending judges ---------------------------------

test('judges: (g) human green on a submitted artifact bypasses all pending judges at once', () => {
  const { engine, store } = makeEngine([researcherDef()]);
  const wf = engine.createInstance('researcherDef', { provide: { question: { text: 'why' } } });

  const run1 = engine.tick(wf).orders[0]!.run;
  engine.green(wf, run1, 'report', { sections: ['a'] });
  engine.close(wf, run1);
  assert.equal(getArt(store, wf, 'report')?.acceptance, 'submitted');

  const res = engine.green(wf, 'human', 'report', { sections: ['a', 'b'], approvedManually: true });
  assert.equal(res.outcome, 'green');

  const art = getArt(store, wf, 'report');
  assert.equal(art?.acceptance, 'green');
  assert.equal(art?.approvals, undefined, 'the human bypass does not sign the ledger, it overrides it');
  const history = store.getArtifactHistory(wf, 'report');
  assert.ok(history?.versions[1]?.events.some((event) => event.action === 'green' && event.actor === 'human'),
    'a human green is recorded as a human lifecycle action, not as the producer');

  const status = engine.status(wf);
  assert.equal(status.done, true);
});

// ---- (h) human retry after a judge-reject stall clears the ledger -----------

test('judges: (h) human retry after a judge-reject stall clears both counters and the ledger', () => {
  const { engine, store } = makeEngine([researcherDef({ maxAttempts: 1 })]);
  const wf = engine.createInstance('researcherDef', { provide: { question: { text: 'why' } } });

  const run1 = engine.tick(wf).orders[0]!.run;
  engine.green(wf, run1, 'report', { sections: [] });
  engine.close(wf, run1);

  const tick2 = engine.tick(wf);
  const rigorOrder = tick2.orders.find((o) => o.step.endsWith('.rigor'))!;
  engine.green(wf, rigorOrder.run, 'report', {}); // rigor approves, partial ledger
  engine.close(wf, rigorOrder.run);
  assert.deepEqual(getArt(store, wf, 'report')?.approvals, { rigor: 1 });

  const completenessOrder = tick2.orders.find((o) => o.step.endsWith('.completeness'))!;
  engine.reject(wf, 'report', completenessOrder.step, 'missing citations');
  engine.close(wf, completenessOrder.run);

  // Stalled (maxAttempts: 1).
  const stalledTick = engine.tick(wf);
  assert.ok(stalledTick.orders.every((o) => o.step !== 'researcher'));

  engine.retry(wf, 'report', 'human', 'go again, be thorough');
  const retried = getArt(store, wf, 'report');
  assert.equal(retried?.acceptance, 'owed');
  assert.equal(retried?.judgmentRejects, 0);
  assert.equal(retried?.approvals, undefined, 'retry clears the stale partial ledger too');

  const resumed = engine.tick(wf);
  assert.ok(resumed.orders.some((o) => o.step === 'researcher'), 'producer resumes after retry');
});

// ---- (i) terminal is applied at judge-approve, not producer-commit -----------

test('judges: (i) terminal applies only once the last judge approves, not at producer commit', () => {
  const d = buildDef({
    name: 'terminalJudgedDef',
    inputs: [{ name: 'question', seedOwed: true }],
    steps: [
      {
        name: 'researcher',
        consumes: ['question'],
        produces: [{ name: 'report', judges: [{ name: 'completeness', body: 'evaluate' }] }],
        terminal: true,
      },
    ],
  });
  const { engine, store } = makeEngine([d]);
  const wf = engine.createInstance('terminalJudgedDef', { provide: { question: { text: 'why' } } });

  const run1 = engine.tick(wf).orders[0]!.run;
  engine.green(wf, run1, 'report', { sections: ['a'] });
  engine.close(wf, run1);

  const submitted = getArt(store, wf, 'report');
  assert.equal(submitted?.acceptance, 'submitted');
  assert.ok(!submitted?.terminal, 'terminal must NOT be applied at producer commit when judges are declared');

  const judgeOrder = engine.tick(wf).orders.find((o) => o.step.endsWith('.completeness'))!;
  engine.green(wf, judgeOrder.run, 'report', {});
  engine.close(wf, judgeOrder.run);

  const final = getArt(store, wf, 'report');
  assert.equal(final?.acceptance, 'green');
  assert.equal(final?.terminal, true, 'terminal applies once the judge approves');
});

// ---- (j) judge throttling — cadence / maxRunsPerDay flow through applySchedule --

test('judges: (j) a judge with maxRunsPerDay: 1 is deferred, not claimed, once its daily budget is spent', () => {
  const d = buildDef({
    name: 'throttledJudgeDef',
    inputs: [{ name: 'question', seedOwed: true }],
    steps: [
      {
        name: 'researcher',
        consumes: ['question'],
        produces: [
          {
            name: 'report',
            judges: [{ name: 'completeness', body: 'evaluate', maxRunsPerDay: 1 }],
          },
        ],
      },
    ],
  });
  const { engine, store } = makeEngine([d]);
  const wf = engine.createInstance('throttledJudgeDef', { provide: { question: { text: 'why' } } });

  const run1 = engine.tick(wf).orders[0]!.run;
  engine.green(wf, run1, 'report', { sections: ['a'] });
  engine.close(wf, run1);

  const tick2 = engine.tick(wf);
  const judgeOrder = tick2.orders.find((o) => o.step.endsWith('.completeness'))!;
  assert.ok(judgeOrder, 'first judge run should be claimed within the daily budget');

  // Reject without closing cleanly re-arms the ledger check, but the key point here
  // is budget accounting: the judge already used its one daily run, so a second
  // eligible firing (before the first is even resolved) must be deferred, not claimed.
  const tick3 = engine.tick(wf);
  const secondJudgeOrder = tick3.orders.find((o) => o.step.endsWith('.completeness'));
  assert.equal(secondJudgeOrder, undefined, 'no second concurrent judge claim once the daily budget (1) is spent');
  const deferredEntry = tick3.deferred.find((f) => f.step === judgeOrder.step);
  assert.equal(deferredEntry?.reason, 'daily-budget');

  // Resolve the in-flight run so acceptance state is left clean.
  engine.green(wf, judgeOrder.run, 'report', {});
  engine.close(wf, judgeOrder.run);
  assert.equal(getArt(store, wf, 'report')?.acceptance, 'green');
});

test('judges: (j2) a judge with cadence defers a re-fire until the gap elapses', () => {
  const d = buildDef({
    name: 'cadenceJudgeDef',
    inputs: [{ name: 'question', seedOwed: true }],
    steps: [
      {
        name: 'researcher',
        consumes: ['question'],
        produces: [
          {
            name: 'report',
            judges: [{ name: 'completeness', body: 'evaluate', cadence: '1h' }],
          },
        ],
        maxAttempts: 5,
      },
    ],
  });
  const { engine, store } = makeEngine([d]);
  const wf = engine.createInstance('cadenceJudgeDef', { provide: { question: { text: 'why' } } });

  const run1 = engine.tick(wf).orders[0]!.run;
  engine.green(wf, run1, 'report', { sections: ['a'] });
  engine.close(wf, run1);

  const t0 = Date.now();
  const tick2 = engine.tick(wf, { now: t0 });
  const judgeOrder = tick2.orders.find((o) => o.step.endsWith('.completeness'))!;
  engine.reject(wf, 'report', judgeOrder.step, 'needs more detail');
  engine.close(wf, judgeOrder.run);

  const run2 = engine.tick(wf, { now: t0 }).orders.find((o) => o.step === 'researcher')!.run;
  engine.green(wf, run2, 'report', { sections: ['a', 'b'] });
  engine.close(wf, run2);

  // Re-fire attempted immediately after the prior judge run — still within the 1h cadence gap.
  const tickSoon = engine.tick(wf, { now: t0 + 60_000 });
  const soonOrder = tickSoon.orders.find((o) => o.step.endsWith('.completeness'));
  assert.equal(soonOrder, undefined, 'judge must not re-fire before its cadence gap elapses');
  const deferredSoon = tickSoon.deferred.find((f) => f.step.endsWith('.completeness'));
  assert.equal(deferredSoon?.reason, 'cadence');

  // Once the cadence gap has elapsed, the judge is eligible again.
  const tickLater = engine.tick(wf, { now: t0 + 61 * 60_000 });
  const laterOrder = tickLater.orders.find((o) => o.step.endsWith('.completeness'));
  assert.ok(laterOrder !== undefined, 'judge should re-fire once the cadence gap has elapsed');
});

// ---- (k) judge authority is scoped to its own judged stem only --------------

test('judges: (k) a judge with inputs:true cannot reject a stem it only consumes for context', () => {
  const { engine, store } = makeEngine([researcherWithInputsJudgeDef()]);
  const wf = engine.createInstance('researcherInputsJudgeDef', { provide: { question: { text: 'why' } } });

  const run1 = engine.tick(wf).orders.find((o) => o.step === 'researcher')!.run;
  engine.green(wf, run1, 'report', { sections: ['a'] });
  engine.close(wf, run1);
  assert.equal(getArt(store, wf, 'report')?.acceptance, 'submitted');

  const tick2 = engine.tick(wf);
  const judgeOrder = tick2.orders.find((o) => o.step.includes('.judges.'))!;
  assert.ok(judgeOrder, 'the inputs:true judge should be eligible on the submitted report');

  const questionBefore = getArt(store, wf, 'question');

  // The judge consumes `question` for context (inputs: true) but does not
  // judge it — rejecting it must be refused, not applied.
  assert.throws(() => engine.reject(wf, 'question', judgeOrder.step, 'trying to reject the wrong stem'));

  // `question` is completely untouched by the refused reject.
  assert.deepEqual(getArt(store, wf, 'question'), questionBefore);

  // The judged `report` is untouched too — still submitted, no ledger change.
  const reportAfter = getArt(store, wf, 'report');
  assert.equal(reportAfter?.acceptance, 'submitted');
  assert.equal(reportAfter?.judgmentRejects, 0);

  // The SAME judge rejecting its own declared stem (`report`) still works.
  const res = engine.reject(wf, 'report', judgeOrder.step, 'actually reject the judged stem');
  assert.equal(res.outcome, 'rejected');
  engine.close(wf, judgeOrder.run);

  const reportRejected = getArt(store, wf, 'report');
  assert.equal(reportRejected?.acceptance, 'rejected');
  assert.equal(reportRejected?.judgmentRejects, 1);
});

// ---- F29: a judge inherits the producer's working directory ---------------------
//
// `synthesizeJudgeSteps`'s docstring has always claimed "everything else ... is
// inherited exactly like an ordinary step". `workdir`/`workdirFrom` were the
// exception, so every judge ran in the throwaway per-run directory and could not
// open the tree it was judging. These tests assert the built StepDef, not prose,
// because the failure mode they guard is silent: a workdir-blind judge still
// runs, still renders a verdict, and still greens.

type JudgeWorkdirOpts = {
  name?: string;
  producerWorkdir?: string;
  producerWorkdirFrom?: string;
  judgeWorkdir?: string;
  judgeWorkdirFrom?: string;
  judgeInputs?: boolean;
};

function workdirDef(opts: JudgeWorkdirOpts = {}): WorkflowDef {
  return buildDef({
    name: opts.name ?? 'workdirJudgeDef',
    inputs: [{ name: 'question', seedOwed: true }, { name: 'workspace', seedOwed: true }],
    steps: [
      {
        name: 'researcher',
        consumes: ['question', 'workspace'],
        ...(opts.producerWorkdir !== undefined ? { workdir: opts.producerWorkdir } : {}),
        ...(opts.producerWorkdirFrom !== undefined ? { workdirFrom: opts.producerWorkdirFrom } : {}),
        produces: [
          {
            name: 'report',
            judges: [
              {
                name: 'rigor',
                body: 'evaluate rigor',
                ...(opts.judgeInputs !== undefined ? { inputs: opts.judgeInputs } : {}),
                ...(opts.judgeWorkdir !== undefined ? { workdir: opts.judgeWorkdir } : {}),
                ...(opts.judgeWorkdirFrom !== undefined ? { workdirFrom: opts.judgeWorkdirFrom } : {}),
              },
            ],
          },
        ],
      },
    ],
  });
}

const judgeStep = (d: WorkflowDef) => d.steps.find((s) => s.name.endsWith('.rigor'))!;

test('judges: (F29.1) a synthesized judge inherits the producer workdirFrom resolution', () => {
  const d = workdirDef({ producerWorkdirFrom: 'workspace.payload.rootPath', judgeInputs: true });
  assert.deepEqual(validateDef(d), []);
  assert.equal(judgeStep(d).workdirFrom, 'workspace.payload.rootPath');
  assert.equal(judgeStep(d).workdir, undefined);
});

test('judges: (F29.2) a synthesized judge inherits a literal producer workdir', () => {
  const d = workdirDef({ producerWorkdir: '/srv/subject' });
  assert.deepEqual(validateDef(d), []);
  assert.equal(judgeStep(d).workdir, '/srv/subject');
  assert.equal(judgeStep(d).workdirFrom, undefined);
});

test('judges: (F29.3) an explicit judge workdir overrides the producer, and does not pair with an inherited workdirFrom', () => {
  const d = workdirDef({ producerWorkdirFrom: 'workspace.payload.rootPath', judgeWorkdir: '/srv/judge' });
  // Both halves of the inheritance are dropped together. Pairing an authored
  // workdir with an inherited workdirFrom would fail validateDef's mutual
  // exclusion on a definition nobody wrote that way.
  assert.deepEqual(validateDef(d), []);
  assert.equal(judgeStep(d).workdir, '/srv/judge');
  assert.equal(judgeStep(d).workdirFrom, undefined);
});

test('judges: (F29.4) an inherited workdirFrom stem the judge does not otherwise consume is added exactly once', () => {
  // inputs is unset, so the judge's default consumes are [report] alone and the
  // inherited stem resolves through neither arm of validateDef's check. Without
  // the consumes extension this definition would HARD-REFUSE to load, which is
  // why the assertion is on the built step rather than on the absence of a throw.
  const d = workdirDef({ producerWorkdirFrom: 'workspace.payload.rootPath' });
  assert.deepEqual(validateDef(d), []);
  const judge = judgeStep(d);
  assert.equal(judge.workdirFrom, 'workspace.payload.rootPath');
  assert.deepEqual(judge.consumes.map((c) => c.stem), ['report', 'workspace']);
});

test('judges: (F29.4b) inputs:true already carries the stem, so the extension stays a no-op', () => {
  const d = workdirDef({ producerWorkdirFrom: 'workspace.payload.rootPath', judgeInputs: true });
  const stems = judgeStep(d).consumes.map((c) => c.stem);
  assert.deepEqual(stems, ['report', 'question', 'workspace']);
  assert.equal(stems.filter((stem) => stem === 'workspace').length, 1);
});

test('judges: (F29.5) workdir and workdirFrom are authorable on a judge', () => {
  const literal = workdirDef({ judgeWorkdir: '/srv/judge' });
  assert.deepEqual(validateDef(literal), []);
  assert.equal(judgeStep(literal).workdir, '/srv/judge');

  const resolved = workdirDef({ judgeWorkdirFrom: 'workspace.payload.rootPath', judgeInputs: true });
  assert.deepEqual(validateDef(resolved), []);
  assert.equal(judgeStep(resolved).workdirFrom, 'workspace.payload.rootPath');

  assert.throws(
    () => workdirDef({ judgeWorkdir: '/srv/judge', judgeWorkdirFrom: 'workspace.payload.rootPath' }),
    (e: unknown) => e instanceof DefError && /may not declare both workdir and workdirFrom/.test(e.message),
  );
});

test('judges: (F29.6) the docstring inheritance guarantee now holds for every judge on the producer', () => {
  const d = buildDef({
    name: 'multiJudgeWorkdirDef',
    inputs: [{ name: 'question', seedOwed: true }, { name: 'workspace', seedOwed: true }],
    steps: [{
      name: 'researcher',
      consumes: ['question', 'workspace'],
      workdirFrom: 'workspace.payload.rootPath',
      produces: [{
        name: 'report',
        judges: [
          { name: 'completeness', body: 'evaluate completeness' },
          { name: 'rigor', body: 'evaluate rigor', inputs: true },
        ],
      }],
    }],
  });
  assert.deepEqual(validateDef(d), []);
  const producer = d.steps.find((s) => s.name === 'researcher')!;
  const judges = d.steps.filter((s) => s.judges !== undefined);
  assert.equal(judges.length, 2);
  for (const judge of judges) {
    assert.equal(judge.workdirFrom, producer.workdirFrom, `judge '${judge.name}' is workdir-blind`);
    assert.ok(
      judge.consumes.some((c) => c.stem === 'workspace'),
      `judge '${judge.name}' cannot resolve its inherited workdirFrom stem`,
    );
  }
});

test('judges: title and description parse onto JudgeDef, copy onto synthesized StepDef, and preserve omission parity', () => {
  const d = buildDef({
    name: 'titledJudges',
    inputs: [{ name: 'question', seedOwed: true }],
    steps: [{
      name: 'researcher',
      consumes: ['question'],
      produces: [{
        name: 'report',
        judges: [
          {
            name: 'completeness',
            title: 'Completeness Check',
            description: 'Ensures all sub-questions are answered.',
            body: 'evaluate completeness',
          },
          {
            name: 'rigor',
            body: 'evaluate rigor',
          },
        ],
      }],
    }],
  });
  assert.deepEqual(validateDef(d), []);

  const producer = d.steps.find((s) => s.name === 'researcher')!;
  const authoredJudges: JudgeDef[] = producer.produces[0]!.judges!;
  assert.equal(authoredJudges[0]!.title, 'Completeness Check');
  assert.equal(authoredJudges[0]!.description, 'Ensures all sub-questions are answered.');
  assert.equal(Object.hasOwn(authoredJudges[1]!, 'title'), false);
  assert.equal(Object.hasOwn(authoredJudges[1]!, 'description'), false);

  const completenessStep = d.steps.find((s) => s.name === 'researcher.report.judges.completeness')!;
  assert.equal(completenessStep.title, 'Completeness Check');
  assert.equal(completenessStep.description, 'Ensures all sub-questions are answered.');

  const rigorStep = d.steps.find((s) => s.name === 'researcher.report.judges.rigor')!;
  assert.equal(Object.hasOwn(rigorStep, 'title'), false);
  assert.equal(Object.hasOwn(rigorStep, 'description'), false);
});

test('judges: validateDef rejects synthesized judge title or description mismatch against authored JudgeDef', () => {
  const base = buildDef({
    name: 'judgeParity',
    inputs: [{ name: 'question', seedOwed: true }],
    steps: [{
      name: 'researcher',
      consumes: ['question'],
      produces: [{
        name: 'report',
        judges: [{
          name: 'completeness',
          title: 'Completeness Check',
          description: 'Checks coverage.',
          body: 'evaluate completeness',
        }],
      }],
    }],
  });

  const titleDrift = structuredClone(base);
  const titleStep = titleDrift.steps.find((s) => s.name === 'researcher.report.judges.completeness')!;
  titleStep.title = 'Different Title';
  const titleErrors = validateDef(titleDrift);
  assert.ok(
    titleErrors.some((e) => e.includes("judge step 'researcher.report.judges.completeness' title must match")),
    `expected title mismatch error, got: ${JSON.stringify(titleErrors)}`,
  );

  const descDrift = structuredClone(base);
  const descStep = descDrift.steps.find((s) => s.name === 'researcher.report.judges.completeness')!;
  delete descStep.description;
  const descErrors = validateDef(descDrift);
  assert.ok(
    descErrors.some((e) => e.includes("judge step 'researcher.report.judges.completeness' description must match")),
    `expected description mismatch error, got: ${JSON.stringify(descErrors)}`,
  );
});
