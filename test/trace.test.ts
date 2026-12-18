/**
 * Integration test for buildTrace: drives real history through the Engine
 * so the trace is validated against data the engine actually writes.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { Engine } from '../src/engine.ts';
import { buildDef } from '../src/defs.ts';
import { buildTrace } from '../src/model.ts';
import { def, input, step } from './helpers.ts';

// The software-delivery wiring (§9), matching model.test.ts exactly.
const delivery = def(
  'delivery',
  [input('proposal')],
  [
    step({ name: 'planner', consumes: ['proposal'], produces: ['plan'] }),
    step({ name: 'builder', consumes: ['plan'], produces: ['pr'] }),
    step({ name: 'reviewer', consumes: ['pr'], produces: ['verdict'] }),
    step({ name: 'merger', consumes: ['verdict'], produces: ['merge'] }),
  ],
);

test('buildTrace: timeline order, consumedInputs, producedStems, and biography events', () => {
  const store = new Store(':memory:');
  const engine = new Engine(store, () => delivery);

  const wf = engine.createInstance('delivery', {
    provide: { proposal: { text: 'test proposal' } },
  });

  // 1. Planner fires successfully
  const tick1 = engine.tick(wf);
  assert.equal(tick1.orders.length, 1);
  const plannerOrder = tick1.orders[0]!;
  assert.equal(plannerOrder.step, 'planner');
  engine.green(wf, plannerOrder.run, 'plan', { plan: 'v1' });
  engine.close(wf, plannerOrder.run, 'ok');

  // 2. Builder fires, produces pr
  const tick2 = engine.tick(wf);
  const builderOrder1 = tick2.orders.find((o) => o.step === 'builder')!;
  assert.ok(builderOrder1, 'builder has an order');
  engine.green(wf, builderOrder1.run, 'pr', { pr: '#1' });
  engine.close(wf, builderOrder1.run, 'ok');

  // Reject the pr artifact (simulating reviewer verdict)
  engine.reject(wf, 'pr', 'reviewer', 'needs changes');

  // Builder fires again (retry)
  const tick3 = engine.tick(wf);
  const builderOrder2 = tick3.orders.find((o) => o.step === 'builder')!;
  assert.ok(builderOrder2, 'builder has a second order after reject');
  engine.green(wf, builderOrder2.run, 'pr', { pr: '#2' });
  engine.close(wf, builderOrder2.run, 'ok');

  // 3. Build the trace
  const artifacts = store.listArtifacts(wf);
  const runs = store.listRuns(wf);
  const trace = buildTrace(delivery, artifacts, runs);

  // --- timeline assertions ---
  assert.ok(trace.timeline.length >= 3, 'at least 3 firings: planner, builder x2');
  // Seq numbers are 1-based and monotone
  for (let i = 0; i < trace.timeline.length; i++) {
    assert.equal(trace.timeline[i]!.seq, i + 1);
  }
  // Ordered by createdAt
  for (let i = 1; i < trace.timeline.length; i++) {
    assert.ok(trace.timeline[i]!.at >= trace.timeline[i - 1]!.at, 'timeline is chronological');
  }
  // The planner event has consumedInputs with proposal version
  const plannerEv = trace.timeline.find((e) => e.step === 'planner')!;
  assert.ok(plannerEv, 'planner event exists');
  assert.ok(plannerEv.consumedInputs !== undefined, 'planner has a fingerprint');
  assert.ok('proposal' in (plannerEv.consumedInputs!), 'planner consumed proposal');
  // The planner's producedStems comes from the def
  assert.deepEqual(plannerEv.producedStems, ['plan'], 'planner produces plan');

  // Builder's producedStems
  const builderEvs = trace.timeline.filter((e) => e.step === 'builder');
  assert.ok(builderEvs.length >= 2, 'two builder firings');
  for (const ev of builderEvs) {
    assert.deepEqual(ev.producedStems, ['pr'], 'builder produces pr');
  }

  // --- artifact biography assertions ---
  const prBio = trace.artifacts.find((a) => a.path === 'pr')!;
  assert.ok(prBio, 'pr biography exists');
  // pr was rejected once then retried — should have at least a 'reject' event
  const rejectEvents = prBio.events.filter((e) => e.action === 'reject');
  assert.ok(rejectEvents.length >= 1, 'pr has at least one reject event');
  assert.ok(prBio.events.length >= 1, 'pr biography has events');

  // --- summary assertions ---
  assert.ok(trace.summary.totalRuns >= 3);
  assert.ok(trace.summary.totalRejects >= 1, 'at least one reject counted');
  assert.equal(typeof trace.summary.done, 'boolean');

  // --- inferenceNote is present and non-empty ---
  assert.ok(typeof trace.inferenceNote === 'string' && trace.inferenceNote.length > 0);

  store.close();
});

test('buildTrace: empty history — no runs, no artifacts returns valid empty trace', () => {
  const store = new Store(':memory:');
  const engine = new Engine(store, () => delivery);

  // Create a workflow that provides the input so artifacts are seeded but never tick
  const wf = engine.createInstance('delivery', {
    provide: { proposal: { text: 'test' } },
  });

  const artifacts = store.listArtifacts(wf);
  const runs = store.listRuns(wf);
  const trace = buildTrace(delivery, artifacts, runs);

  assert.deepEqual(trace.timeline, [], 'no runs means empty timeline');
  assert.ok(Array.isArray(trace.artifacts), 'artifacts still present');
  assert.equal(trace.summary.totalRuns, 0);
  assert.equal(trace.summary.totalRejects, 0);
  assert.equal(trace.summary.totalRetries, 0);
  assert.deepEqual(trace.summary.stalledArtifacts, []);
  assert.equal(typeof trace.summary.done, 'boolean');
  assert.ok(trace.inferenceNote.length > 0);

  store.close();
});

test('buildTrace: modifier-scoped judges appear only when their active deep runs were claimed', () => {
  const scoped = buildDef({
    name: 'scoped-trace',
    modifiers: ['express', 'standard', 'deep'],
    inputs: [{ name: 'proposal', seedOwed: true }],
    steps: [{
      name: 'builder',
      consumes: ['proposal'],
      produces: [{
	name: 'pr',
	judges: [
	  { name: 'evidence', body: 'check evidence', modifiers: ['deep'] },
	  { name: 'rigor', body: 'check rigor', modifiers: ['deep'] },
	],
      }],
    }],
  });

  for (const modifier of ['express', 'standard']) {
    const store = new Store(':memory:');
    const engine = new Engine(store, () => scoped);
    const wf = engine.createInstance(scoped.name, { modifier, provide: { proposal: { text: modifier } } });
    const producer = engine.tick(wf).orders[0]!;
    assert.equal(engine.green(wf, producer.run, 'pr', {}).outcome, 'green');
    engine.close(wf, producer.run);
    const trace = buildTrace(scoped, store.listArtifacts(wf), store.listRuns(wf));
    assert.deepEqual(trace.timeline.filter((event) => event.step.includes('.judges.')), [], `${modifier} has no judge runs in its trace`);
    store.close();
  }

  const store = new Store(':memory:');
  const engine = new Engine(store, () => scoped);
  const wf = engine.createInstance(scoped.name, { modifier: 'deep', provide: { proposal: { text: 'deep' } } });
  const producer = engine.tick(wf).orders[0]!;
  assert.equal(engine.green(wf, producer.run, 'pr', {}).outcome, 'submitted');
  engine.close(wf, producer.run);
  const claimed = engine.tick(wf).orders.filter((order) => order.step.includes('.judges.')).map((order) => order.step).sort();
  assert.deepEqual(claimed, ['builder.pr.judges.evidence', 'builder.pr.judges.rigor']);
  const trace = buildTrace(scoped, store.listArtifacts(wf), store.listRuns(wf));
  assert.deepEqual(
    trace.timeline.filter((event) => event.step.includes('.judges.')).map((event) => event.step).sort(),
    claimed,
    'the trace records exactly the active judge runs that were claimed',
  );
  store.close();
});

test('buildTrace attaches stepTitle/stepDescription for titled steps and synthesized judges and omits absent keys', () => {
  const titledDef = buildDef({
    name: 'titled-trace',
    inputs: [{ name: 'proposal', seedOwed: true }],
    steps: [
      {
        name: 'planner',
        title: 'Plan Work',
        description: 'Creates the implementation plan.',
        consumes: ['proposal'],
        produces: [{
          name: 'plan',
          judges: [
            {
              name: 'quality',
              title: 'Quality Gate',
              description: 'Verifies plan readiness.',
              body: 'Check plan.',
            },
            {
              name: 'quick',
              body: 'Quick check.',
            },
          ],
        }],
      },
      {
        name: 'builder',
        consumes: ['plan'],
        produces: ['pr'],
      },
    ],
  });

  const store = new Store(':memory:');
  const engine = new Engine(store, () => titledDef);
  const wf = engine.createInstance(titledDef.name, { provide: { proposal: { text: 'ship it' } } });

  const planOrder = engine.tick(wf).orders[0]!;
  engine.green(wf, planOrder.run, 'plan', { plan: 'v1' });
  engine.close(wf, planOrder.run, 'ok');

  const judgeOrders = engine.tick(wf).orders;
  assert.equal(judgeOrders.length, 2);
  for (const order of judgeOrders) {
    engine.green(wf, order.run, 'plan', { ok: true });
    engine.close(wf, order.run, 'ok');
  }

  const builderOrder = engine.tick(wf).orders[0]!;
  engine.green(wf, builderOrder.run, 'pr', { pr: '#1' });
  engine.close(wf, builderOrder.run, 'ok');

  const trace = buildTrace(titledDef, store.listArtifacts(wf), store.listRuns(wf));
  const byStep = new Map(trace.timeline.map((e) => [e.step, e]));

  const plannerEv = byStep.get('planner')!;
  assert.equal(plannerEv.stepTitle, 'Plan Work');
  assert.equal(plannerEv.stepDescription, 'Creates the implementation plan.');

  const qualityEv = byStep.get('planner.plan.judges.quality')!;
  assert.equal(qualityEv.stepTitle, 'Quality Gate');
  assert.equal(qualityEv.stepDescription, 'Verifies plan readiness.');

  const quickEv = byStep.get('planner.plan.judges.quick')!;
  assert.equal(Object.hasOwn(quickEv, 'stepTitle'), false);
  assert.equal(Object.hasOwn(quickEv, 'stepDescription'), false);

  const builderEv = byStep.get('builder')!;
  assert.equal(Object.hasOwn(builderEv, 'stepTitle'), false);
  assert.equal(Object.hasOwn(builderEv, 'stepDescription'), false);

  store.close();
});
