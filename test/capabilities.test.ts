/**
 * A2 — capability claim filter tests.
 *
 * A tick caller may pass an optional `capabilities` filter; a step may declare
 * its own `capabilities`. A firing is claimable iff the caller passes NO filter
 * at all, OR the step declares no capabilities, OR the two match. Disjoint →
 * the firing is deferred as `'capability-mismatch'` and left for a matching
 * caller. The deep tick threads the same filter into `calls:` children.
 *
 * Note the distinction an empty array now carries: omitting `capabilities`
 * means "no filter presented" (a local operator — claim everything), while
 * passing `[]` means a crew that serves nothing, which matches only
 * capability-silent steps. Matching itself lives in `capabilities.ts`; these
 * tests drive it through the engine.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Engine } from '../src/engine.ts';
import { openStore } from '../src/store.ts';
import { buildDef } from '../src/defs.ts';
import type { Store } from '../src/store.ts';
import type { StepDef, WorkflowDef } from '../src/types.ts';
import {
  applyCapabilityMappings,
  applyCapabilityRewrites,
  CAPABILITY_WILDCARD,
  capabilityName,
  CapabilityPatternError,
  capabilityPatternMatches,
  claimMatches,
  compareCapabilityPatternSpecificity,
  composeCapabilities,
  isValidCapabilityPattern,
  isWildcardCapabilityPattern,
  parseCapabilityPattern,
  resolveStepCapabilities,
  selectBestCapabilityPattern,
} from '../src/capabilities.ts';
import { def, input, step } from './helpers.ts';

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

// A def with a capability-routed step, a differently-capability-routed step, and an without capabilities one —
// all three eligible off the same seeded input.
const mixedDef = def(
  'mixed',
  [input('proposal')],
  [
    step({ name: 'alpha', consumes: ['proposal'], produces: ['a'], capabilities: ['x'] }),
    step({ name: 'beta', consumes: ['proposal'], produces: ['b'], capabilities: ['y'] }),
    step({ name: 'gamma', consumes: ['proposal'], produces: ['c'] }),
  ],
);

// ---- Test 1: no filter claims everything (byte-for-byte today's behavior) ----

test('capabilities: no caller filter claims every eligible firing, labeled or not', () => {
  const { engine } = makeEngine([mixedDef]);
  const wf = engine.createInstance('mixed');

  const t = engine.tick(wf, { now: 0 });
  const steps = t.orders.map((o) => o.step).sort();
  assert.deepEqual(steps, ['alpha', 'beta', 'gamma'], 'no filter = claim all');
  assert.equal(t.deferred.filter((d) => d.reason === 'capability-mismatch').length, 0);
});

// ---- Test 2: filter claims intersecting + without capabilities, defers disjoint ----------

test('capabilities: filter claims matching + uncapability-routed steps, defers the disjoint one', () => {
  const { engine } = makeEngine([mixedDef]);
  const wf = engine.createInstance('mixed');

  const t = engine.tick(wf, { now: 0, capabilities: ['x'] });
  const claimed = t.orders.map((o) => o.step).sort();
  // alpha (capabilities ['x'] intersect) + gamma (no capabilities = universal); beta deferred.
  assert.deepEqual(claimed, ['alpha', 'gamma']);

  const mismatches = t.deferred.filter((d) => d.reason === 'capability-mismatch');
  assert.equal(mismatches.length, 1);
  assert.equal(mismatches[0]!.step, 'beta');
});

// ---- Test 3: any-overlap intersection claims (["a","b"] vs ["b","c"]) ---------

test('capabilities: partial overlap between filter and step capabilities claims', () => {
  const overlapDef = def(
    'overlap',
    [input('proposal')],
    [step({ name: 'runner', consumes: ['proposal'], produces: ['out'], capabilities: ['b', 'c'] })],
  );
  const { engine } = makeEngine([overlapDef]);
  const wf = engine.createInstance('overlap');

  const t = engine.tick(wf, { now: 0, capabilities: ['a', 'b'] });
  assert.equal(t.orders.length, 1);
  assert.equal(t.orders[0]!.step, 'runner');
});

// ---- Test 4: a disjoint firing is deferred, then claimed by a matching caller -

test('capabilities: disjoint firing defers, then a matching caller claims it', () => {
  const soloDef = def(
    'solo',
    [input('proposal')],
    [step({ name: 'beta', consumes: ['proposal'], produces: ['b'], capabilities: ['y'] })],
  );
  const { engine } = makeEngine([soloDef]);
  const wf = engine.createInstance('solo');

  // A caller/Shift serving only 'x' must not claim the 'y' step.
  const t1 = engine.tick(wf, { now: 0, capabilities: ['x'] });
  assert.equal(t1.orders.length, 0, 'disjoint caller claims nothing');
  const mismatch = t1.deferred.find((d) => d.reason === 'capability-mismatch');
  assert.ok(mismatch, 'the firing is reported as capability-mismatch, not silently dropped');
  assert.equal(mismatch!.step, 'beta');

  // A caller/Shift serving 'y' claims the same firing on a later tick.
  const t2 = engine.tick(wf, { now: 1, capabilities: ['y'] });
  assert.equal(t2.orders.length, 1);
  assert.equal(t2.orders[0]!.step, 'beta');
});

// ---- Test 5: an empty caller list matches ONLY capability-silent steps --------

test('capabilities: an empty caller list claims only capability-silent steps', () => {
  // The A2 caller-side close. Presenting `[]` is a crew that serves nothing —
  // previously it bypassed the filter entirely and could claim every step,
  // including compounds its shift cannot resolve, at one claim/release cycle
  // each. It now matches only steps that authored no capabilities.
  const { engine } = makeEngine([mixedDef]);
  const wf = engine.createInstance('mixed');

  const t = engine.tick(wf, { now: 0, capabilities: [] });
  assert.deepEqual(t.orders.map((o) => o.step), ['gamma'], 'only the capability-silent step');
  assert.deepEqual(
    t.deferred.filter((d) => d.reason === 'capability-mismatch').map((d) => d.step).sort(),
    ['alpha', 'beta'],
  );
});

test('capabilities: omitting the filter is NOT the same as passing an empty list', () => {
  const { engine } = makeEngine([mixedDef]);
  const wf = engine.createInstance('mixed');

  // No key at all — a local operator ticking their own instance.
  const t = engine.tick(wf, { now: 0 });
  assert.equal(t.orders.length, 3, 'an absent filter still claims everything');
});

// ---- Test 6: deep tick threads the filter into a calls: child ----------------

// A labeled child step, and a parent that calls it with an empty gate (spawns on
// the first tick). The parent's own calls: step never emits a worker order.
const childLabeledDef: WorkflowDef = {
  ...def(
    'childLabeled',
    [],
    [step({ name: 'runner', produces: ['outcome'], capabilities: ['claude'] })],
  ),
  outputs: ['outcome'],
};

const parentCallsDef: WorkflowDef = def(
  'parentCalls',
  [],
  [
    {
      ...step({ name: 'deliver', produces: ['delivered'] }),
      calls: 'childLabeled',
      callsInputs: {},
      consumes: [],
    } as StepDef,
  ],
);

test('capabilities: deep tick threads the filter into a calls: child — no cross-claim', () => {
  const { engine, store } = makeEngine([childLabeledDef, parentCallsDef]);
  const parentWf = engine.createInstance('parentCalls');

  // A Shift serving only 'codex' ticks deep. The child spawns (machine-
  // handled, filter-independent) but its 'claude' runner must NOT be claimed.
  const t1 = engine.tick(parentWf, { now: 0, capabilities: ['codex'] });
  const child = store.findChildByParent(parentWf, 'delivered');
  assert.ok(child, 'child instance is spawned regardless of the capability filter');
  assert.ok(t1.orders.every((o) => o.step !== 'runner'), 'mismatched Shift does not cross-claim the child runner');
  const childMismatch = t1.deferred.find((d) => d.reason === 'capability-mismatch' && d.step === 'runner');
  assert.ok(childMismatch, 'the child runner is reported deferred');
  assert.equal(childMismatch!.workflow, child!.id, 'the deferral is stamped with the child workflow id');

  // A Shift serving 'claude' claims the child runner on a later deep tick.
  const t2 = engine.tick(parentWf, { now: 1, capabilities: ['claude'] });
  const runnerOrder = t2.orders.find((o) => o.step === 'runner');
  assert.ok(runnerOrder, 'matching Shift claims the child runner');
  assert.equal(runnerOrder!.workflow, child!.id);
});

// ---- composition: authored capabilities + the run's modifier ----------------
//
// `composeCapabilities` and `claimMatches` are pure and tested directly here;
// the engine tests below prove the same rules through a real tick, which is the
// only path that can prove the ORDER carries what the filter matched against.

test('composeCapabilities suffixes every authored capability with the modifier', () => {
  assert.deepEqual(composeCapabilities(['wise', 'build'], 'deep'), ['wise:deep', 'build:deep']);
});

test('composeCapabilities returns the authored list unchanged for an unmodified run', () => {
  // Not a copy-by-reference detail: an unmodified run must offer exactly what
  // the def authored, byte for byte, so every pre-modifier binding still matches.
  assert.deepEqual(composeCapabilities(['wise'], undefined), ['wise']);
});

test('composeCapabilities leaves a capability-silent step silent, modifier or not', () => {
  // A lone ':deep' would be a capability no crew could ever bind meaningfully.
  assert.deepEqual(composeCapabilities([], 'deep'), []);
  assert.deepEqual(composeCapabilities(undefined, 'deep'), []);
});

test('capabilityName splits on the FIRST separator', () => {
  assert.equal(capabilityName('wise'), 'wise');
  assert.equal(capabilityName('wise:deep'), 'wise');
  // An authored name can never contain the separator, so a second colon is part
  // of the modifier, never a second name boundary.
  assert.equal(capabilityName('wise:deep:extra'), 'wise');
});

test('claimMatches: exact mode rejects a crew bound to the name part only', () => {
  // Scenario A. A crew is bound to `wise:deep`, so the order belongs to crews
  // that opted into that slice; a bare-`wise` crew must not take it.
  assert.equal(claimMatches(['wise:deep'], ['wise'], { 'wise:deep': 'exact' }), false);
  assert.equal(claimMatches(['wise:deep'], ['wise:deep'], { 'wise:deep': 'exact' }), true);
});

test('claimMatches: name mode accepts any crew sharing the name part', () => {
  // Scenario B. No binding exists for the compound, so the modifier is ignored
  // on both sides.
  const modes = { 'wise:deep': 'name' } as const;
  assert.equal(claimMatches(['wise:deep'], ['wise'], modes), true);
  assert.equal(claimMatches(['wise:deep'], ['wise:standard'], modes), true);
  assert.equal(claimMatches(['wise:deep'], ['build:deep'], modes), false, 'a different name part never matches');
});

test('claimMatches: an unlisted capability defaults to name mode', () => {
  assert.equal(claimMatches(['wise:deep'], ['wise']), true);
});

test('claimMatches: the mode is looked up per offered capability', () => {
  // A two-capability step whose compounds have different bindings: `build:deep`
  // is exactly bound, `wise:deep` is not. A bare-`wise` crew still claims via
  // the name-mode capability; a bare-`build` crew does not.
  const modes = { 'build:deep': 'exact', 'wise:deep': 'name' } as const;
  assert.equal(claimMatches(['build:deep', 'wise:deep'], ['wise'], modes), true);
  assert.equal(claimMatches(['build:deep'], ['build'], modes), false);
});

// ---- the engine composes at offer time, and matches on what it composed -----

const gradedDef = (): WorkflowDef => ({
  ...def(
    'graded',
    [input('proposal')],
    [step({ name: 'builder', consumes: ['proposal'], produces: ['pr'], capabilities: ['build', 'wise'] })],
    ['express', 'deep'],
  ),
});

test('an order carries the composed capabilities and the run modifier', () => {
  const { engine } = makeEngine([gradedDef()]);
  const wf = engine.createInstance('graded', { modifier: 'deep' });

  const t = engine.tick(wf, { now: 0, capabilities: ['build:deep'] });
  assert.equal(t.orders.length, 1);
  assert.deepEqual(t.orders[0]!.capabilities, ['build:deep', 'wise:deep']);
  assert.equal(t.orders[0]!.modifier, 'deep');
});

test('an unmodified run offers the authored capabilities and stamps no modifier', () => {
  const { engine } = makeEngine([gradedDef()]);
  const wf = engine.createInstance('graded');

  const t = engine.tick(wf, { now: 0, capabilities: ['build'] });
  assert.equal(t.orders.length, 1);
  assert.deepEqual(t.orders[0]!.capabilities, ['build', 'wise']);
  assert.equal(t.orders[0]!.modifier, undefined);
});

test('a modified run stamps the modifier on a capability-silent step, with no capabilities', () => {
  // The two order fields are independent: the brief surfaces the run's grade of
  // service even where the step itself expresses no routing preference.
  const silent = def(
    'silentGraded',
    [input('proposal')],
    [step({ name: 'runner', consumes: ['proposal'], produces: ['out'] })],
    ['deep'],
  );
  const { engine } = makeEngine([silent]);
  const wf = engine.createInstance('silentGraded', { modifier: 'deep' });

  const t = engine.tick(wf, { now: 0 });
  assert.equal(t.orders.length, 1);
  assert.equal(t.orders[0]!.capabilities, undefined, 'nothing to compose onto');
  assert.equal(t.orders[0]!.modifier, 'deep');
});

test('a scoped judge capability override is composed and claim-filtered as the active judge offer', () => {
  const scopedJudge = buildDef({
    name: 'scoped-judge-override',
    modifiers: ['standard', 'deep'],
    inputs: [{ name: 'proposal', seedOwed: true }],
    steps: [{
      name: 'builder',
      consumes: ['proposal'],
      capabilities: ['build'],
      produces: [{
	name: 'pr',
	judges: [{ name: 'evidence', body: 'check evidence', capabilities: ['review'], modifiers: ['deep'] }],
      }],
    }],
  });
  const { engine } = makeEngine([scopedJudge]);
  const wf = engine.createInstance(scopedJudge.name, { modifier: 'deep', provide: { proposal: { text: 'x' } } });
  const producer = engine.tick(wf, { now: 0, capabilities: ['build:deep'] }).orders[0]!;
  assert.equal(engine.green(wf, producer.run, 'pr', {}).outcome, 'submitted');
  engine.close(wf, producer.run);

  const judgeTick = engine.tick(wf, { now: 1, capabilities: ['review:deep'] });
  const judge = judgeTick.orders.find((order) => order.step.endsWith('.evidence'));
  assert.ok(judge, 'the active scoped judge is claimed by its override capability');
  assert.deepEqual(judge!.capabilities, ['review:deep']);
  assert.equal(judge!.modifier, 'deep');
  assert.ok(!judgeTick.deferred.some((deferred) => deferred.step === judge!.step && deferred.reason === 'capability-mismatch'));
});

test('a crew bound to the bare capability is refused an exactly-bound compound', () => {
  // Scenario A end to end: the hub stamps `exact` for `build:deep`, so the
  // bare-`build` crew is deferred rather than claiming a compound its shift may
  // not resolve the same way.
  const { engine } = makeEngine([gradedDef()]);
  const wf = engine.createInstance('graded', { modifier: 'deep' });

  const t = engine.tick(wf, {
    now: 0,
    capabilities: ['build'],
    matchModes: { 'build:deep': 'exact', 'wise:deep': 'exact' },
  });
  assert.equal(t.orders.length, 0);
  assert.equal(t.deferred.filter((d) => d.reason === 'capability-mismatch').length, 1);

  // The exactly-bound crew claims the same firing.
  const t2 = engine.tick(wf, {
    now: 1,
    capabilities: ['wise:deep'],
    matchModes: { 'build:deep': 'exact', 'wise:deep': 'exact' },
  });
  assert.equal(t2.orders.length, 1);
  assert.deepEqual(t2.orders[0]!.capabilities, ['build:deep', 'wise:deep']);
});

test('with no binding for the compound, a bare-capability crew claims it (name-match)', () => {
  // Scenario B: no mode stamped at all, so the default (name) applies.
  const { engine } = makeEngine([gradedDef()]);
  const wf = engine.createInstance('graded', { modifier: 'deep' });

  const t = engine.tick(wf, { now: 0, capabilities: ['build'] });
  assert.equal(t.orders.length, 1);
  assert.deepEqual(t.orders[0]!.capabilities, ['build:deep', 'wise:deep'], 'the offer is still the compound');
});

test('a claimed order is never recomposed — the stamped offer is the record', () => {
  // The order persisted with the run is the routing snapshot the shift resolved
  // against. Republishing or re-ticking must not rewrite it.
  const { engine, store } = makeEngine([gradedDef()]);
  const wf = engine.createInstance('graded', { modifier: 'deep' });

  const order = engine.tick(wf, { now: 0, capabilities: ['build:deep'] }).orders[0]!;
  const stored = store.getRun(order.run)?.order;
  assert.deepEqual(stored?.capabilities, ['build:deep', 'wise:deep']);
  assert.equal(stored?.modifier, 'deep');

  // A second tick finds the claim in flight and issues nothing new.
  const t2 = engine.tick(wf, { now: 1, capabilities: ['build:deep'] });
  assert.equal(t2.orders.length, 0);
  assert.ok(t2.deferred.some((d) => d.reason === 'in-flight'));
});

test('crew stamps are copied onto the offered order and absent without caller input', () => {
  const { engine } = makeEngine([gradedDef()]);
  const wf = engine.createInstance('graded', { modifier: 'deep' });

  const stamped = engine.tick(wf, {
    now: 0,
    capabilities: ['build:deep'],
    crewStamps: { 'build:deep': ['openai'] },
  }).orders[0]!;
  assert.deepEqual(stamped.crews, ['openai']);

  const { engine: unstampedEngine } = makeEngine([gradedDef()]);
  const unstampedWf = unstampedEngine.createInstance('graded', { modifier: 'deep' });
  const unstamped = unstampedEngine.tick(unstampedWf, { now: 0, capabilities: ['build:deep'] }).orders[0]!;
  assert.equal(unstamped.crews, undefined);
});

test('crew stamps union each offered capability in offer order without duplicates', () => {
  const { engine } = makeEngine([gradedDef()]);
  const wf = engine.createInstance('graded', { modifier: 'deep' });
  const order = engine.tick(wf, {
    now: 0,
    capabilities: ['build:deep'],
    crewStamps: {
      'build:deep': ['openai', 'shared'],
      'wise:deep': ['shared', 'anthropic'],
    },
  }).orders[0]!;

  assert.deepEqual(order.capabilities, ['build:deep', 'wise:deep']);
  assert.deepEqual(order.crews, ['openai', 'shared', 'anthropic']);
});

// ---- capability rewrites: the caller reroutes, the engine substitutes -------

test('applyCapabilityRewrites: no matching rule leaves the offer untouched', () => {
  const r = applyCapabilityRewrites(['build:express'], { 'wise:express': 'wise:standard' });
  assert.deepEqual(r.offered, ['build:express']);
  assert.equal(r.reroutedFrom, undefined, 'absent when nothing changed');
});

test('applyCapabilityRewrites: a rule substitutes and records what it replaced', () => {
  const r = applyCapabilityRewrites(['build:express', 'wise:express'], {
    'build:express': 'build:standard',
  });
  assert.deepEqual(r.offered, ['build:standard', 'wise:express']);
  assert.deepEqual(r.reroutedFrom, ['build:express', 'wise:express'], 'the whole original offer');
});

test('applyCapabilityRewrites: a rewrite is a single hop, never chased', () => {
  // `b` also has a rule, but a target is never itself looked up: the caller is
  // responsible for resolving a chain before handing the map over.
  const r = applyCapabilityRewrites(['a:x'], { 'a:x': 'b:x', 'b:x': 'c:x' });
  assert.deepEqual(r.offered, ['b:x']);
});

test('applyCapabilityRewrites: two capabilities rerouted onto one target collapse', () => {
  const r = applyCapabilityRewrites(['build:express', 'wise:express'], {
    'build:express': 'utility',
    'wise:express': 'utility',
  });
  assert.deepEqual(r.offered, ['utility']);
});

test('applyCapabilityRewrites: an identity rule is not a reroute', () => {
  const r = applyCapabilityRewrites(['build:express'], { 'build:express': 'build:express' });
  assert.deepEqual(r.offered, ['build:express']);
  assert.equal(r.reroutedFrom, undefined);
});

test('applyCapabilityRewrites: an untouched offer is returned verbatim, duplicates included', () => {
  // Dedup is a consequence of REROUTING, not a tidy-up applied on the way past.
  // `defs.ts` validates each authored capability but never rejects a duplicate,
  // and `composeCapabilities` preserves that multiplicity — so deduplicating an
  // offer no rule touched would silently change `order.capabilities` for a
  // caller that supplied no rewrites at all.
  const none = applyCapabilityRewrites(['a:x', 'a:x'], {});
  assert.deepEqual(none.offered, ['a:x', 'a:x'], 'byte-for-byte when no rule fires');
  assert.equal(none.reroutedFrom, undefined);

  const identity = applyCapabilityRewrites(['a:x', 'a:x'], { 'a:x': 'a:x' });
  assert.deepEqual(identity.offered, ['a:x', 'a:x'], 'an identity rule is not a change either');
  assert.equal(identity.reroutedFrom, undefined);

  // ...but once a rule DOES fire, collapsing onto one target is the point.
  const fired = applyCapabilityRewrites(['a:x', 'a:x'], { 'a:x': 'b:x' });
  assert.deepEqual(fired.offered, ['b:x'], 'the rewritten offer still collapses');
  assert.deepEqual(fired.reroutedFrom, ['a:x', 'a:x'], 'the whole original offer, duplicates and all');
});

test('a step authoring a duplicate capability stamps it unchanged when no rewrites are supplied', () => {
  // The observable half of the rule above: adding the rewrite pass to the stamp
  // path must not alter what an ordinary tick records. Without the verbatim
  // return this stamps ['dup:deep'] and the order's routing snapshot silently
  // stops matching what the def asked for.
  const dupDef = def(
    'dupGraded',
    [input('proposal')],
    [step({ name: 'builder', consumes: ['proposal'], produces: ['pr'], capabilities: ['dup', 'dup'] })],
    ['deep'],
  );
  const { engine } = makeEngine([dupDef]);
  const wf = engine.createInstance('dupGraded', { modifier: 'deep' });

  const t = engine.tick(wf, { now: 0 });
  assert.equal(t.orders.length, 1);
  assert.deepEqual(t.orders[0]!.capabilities, ['dup:deep', 'dup:deep'], 'multiplicity preserved');
  assert.equal(t.orders[0]!.reroutedFrom, undefined, 'no rule fired, so no reroute record');
});

test('a rewritten offer is matched and stamped as the reroute target', () => {
  // The whole point: a crew serving only `build:standard`/`wise:standard` claims
  // an `express` run, and the ORDER says `standard` — which is what the shift
  // resolves its model against.
  const { engine } = makeEngine([gradedDef()]);
  const wf = engine.createInstance('graded', { modifier: 'express' });

  const rewrites = { 'build:express': 'build:standard', 'wise:express': 'wise:standard' };
  const t = engine.tick(wf, {
    now: 0,
    capabilities: ['build:standard', 'wise:standard'],
    matchModes: { 'build:standard': 'exact', 'wise:standard': 'exact' },
    capabilityRewrites: rewrites,
  });

  assert.equal(t.orders.length, 1);
  const order = t.orders[0]!;
  assert.deepEqual(order.capabilities, ['build:standard', 'wise:standard'], 'served capability');
  assert.deepEqual(order.reroutedFrom, ['build:express', 'wise:express'], 'requested capability');
  assert.deepEqual(order.crews, undefined, 'no stamps supplied');
});

test('crew stamps key on the post-rewrite served capability', () => {
  const { engine } = makeEngine([gradedDef()]);
  const wf = engine.createInstance('graded', { modifier: 'express' });

  const order = engine.tick(wf, {
    now: 0,
    capabilities: ['build:standard'],
    capabilityRewrites: { 'build:express': 'build:standard', 'wise:express': 'wise:standard' },
    crewStamps: {
      'build:express': ['wrong'],
      'build:standard': ['openai'],
    },
  }).orders[0]!;

  assert.deepEqual(order.capabilities, ['build:standard', 'wise:standard']);
  assert.deepEqual(order.crews, ['openai']);
});

test('a reroute never rewrites the run modifier', () => {
  // The instance keeps the grade of service it was started with. Only the offer
  // moved, and the order still reports the modifier that was asked for.
  const { engine, store } = makeEngine([gradedDef()]);
  const wf = engine.createInstance('graded', { modifier: 'express' });

  const t = engine.tick(wf, {
    now: 0,
    capabilities: ['build:standard'],
    capabilityRewrites: { 'build:express': 'build:standard' },
  });
  assert.equal(t.orders[0]!.modifier, 'express');
  assert.equal(store.getWorkflow(wf)?.modifier, 'express', 'the stored run record is untouched');
});

test('the filter and the stamped order apply the same rewrite', () => {
  // A crew presenting only the PRE-rewrite capability must not claim: what is
  // matched is what gets stamped, or a shift would receive an order whose
  // capability it never agreed to serve.
  const { engine } = makeEngine([gradedDef()]);
  const wf = engine.createInstance('graded', { modifier: 'express' });

  const t = engine.tick(wf, {
    now: 0,
    capabilities: ['build:express'],
    matchModes: { 'build:standard': 'exact', 'wise:standard': 'exact' },
    capabilityRewrites: { 'build:express': 'build:standard', 'wise:express': 'wise:standard' },
  });
  assert.equal(t.orders.length, 0);
  assert.equal(t.deferred.filter((d) => d.reason === 'capability-mismatch').length, 1);
});

test('no rewrites supplied is byte-for-byte the pre-rewrite behavior', () => {
  const { engine } = makeEngine([gradedDef()]);
  const wf = engine.createInstance('graded', { modifier: 'deep' });

  const t = engine.tick(wf, { now: 0, capabilities: ['build:deep'] });
  assert.deepEqual(t.orders[0]!.capabilities, ['build:deep', 'wise:deep']);
  assert.equal(t.orders[0]!.reroutedFrom, undefined);
});

// ---- mapping: the AUTHORED name → the org's own capability name ------------
//
// A def installed from elsewhere must be scoped by default: repo A's `coding`
// and repo B's `coding` are unrelated until someone links them deliberately.
// That is expressed as a per-run map from the AUTHORED capability to the org
// capability, applied BEFORE composition, so one entry covers every grade the
// step can be offered at. The full chain is now:
//
//     authored → mapped → composed with the modifier → rewritten → offered
//
// Mapping and rewriting stay separate inputs on purpose: a mapping is keyed by
// the authored name and runs first, a rewrite is keyed by the composed string
// and runs last, and the reroute mechanism already owns the rewrite key space.
// The engine enforces both and chooses neither.

test('applyCapabilityMappings: an authored list no entry touches is returned BY REFERENCE', () => {
  // Reference identity, not just deep equality, is the property that makes an
  // absent map exact identity rather than merely equivalent: composition
  // downstream receives the very array it received before this pass existed.
  // Without it an ordinary tick would start deduping a step that authored
  // ['dup','dup'] and silently change what the order stamps.
  const authored = ['a', 'a'];
  const mapped = applyCapabilityMappings(authored, {});
  assert.equal(mapped, authored, 'the identical array, not a copy');
  assert.deepEqual(mapped, ['a', 'a'], 'multiplicity preserved');

  assert.equal(applyCapabilityMappings(undefined, {}), undefined, 'a capability-silent step stays silent');
  const empty: string[] = [];
  assert.equal(applyCapabilityMappings(empty, { a: 'b' }), empty, 'an empty list falls straight through');
});

test('applyCapabilityMappings: an identity entry is not a change', () => {
  const authored = ['a', 'a'];
  const mapped = applyCapabilityMappings(authored, { a: 'a' });
  assert.equal(mapped, authored, 'mapping a name onto itself leaves the list untouched');
  assert.deepEqual(mapped, ['a', 'a']);
});

test('applyCapabilityMappings: a firing entry maps, and two names onto one target collapse', () => {
  assert.deepEqual(applyCapabilityMappings(['a', 'b'], { a: 'x', b: 'x' }), ['x']);
  assert.deepEqual(applyCapabilityMappings(['a', 'a'], { a: 'x' }), ['x'], 'dedup is a consequence of mapping');
});

test('applyCapabilityMappings: a mapping is a single hop, never chased', () => {
  // `b` also has an entry, but a target is never itself looked up: the caller
  // resolves any chain before handing the map over. Same contract as a rewrite.
  assert.deepEqual(applyCapabilityMappings(['a'], { a: 'b', b: 'c' }), ['b']);
});

test('applyCapabilityMappings: an unmapped name in a partly-mapped list passes through', () => {
  assert.deepEqual(
    applyCapabilityMappings(['build', 'wise'], { build: 'repo-a-flow.build' }),
    ['repo-a-flow.build', 'wise'],
  );
});

test('applyCapabilityMappings: lookup is by OWN property', () => {
  // Keys are arbitrary authored words. An authored `constructor` must resolve
  // to "no entry", not to an inherited Object.prototype member.
  const authored = ['constructor', 'toString'];
  assert.equal(applyCapabilityMappings(authored, {}), authored, 'no inherited member fires');
});

// A def authoring the bare `coding` capability at two grades — the third-party
// shape a mapping exists to scope.
const codingDef = (): WorkflowDef => def(
  'coding',
  [input('proposal')],
  [step({ name: 'builder', consumes: ['proposal'], produces: ['pr'], capabilities: ['coding'] })],
  ['express', 'deep'],
);

test('capability mapping: no mapping supplied is byte-for-byte the pre-mapping behavior', () => {
  const { engine } = makeEngine([gradedDef()]);
  const wf = engine.createInstance('graded', { modifier: 'deep' });

  const absent = engine.tick(wf, { now: 0, capabilities: ['build:deep'] });
  assert.equal(absent.orders.length, 1);
  assert.deepEqual(absent.orders[0]!.capabilities, ['build:deep', 'wise:deep']);
  assert.equal(absent.orders[0]!.reroutedFrom, undefined);

  // An empty map must be indistinguishable from an absent one.
  const { engine: e2 } = makeEngine([gradedDef()]);
  const wf2 = e2.createInstance('graded', { modifier: 'deep' });
  const empty = e2.tick(wf2, { now: 0, capabilities: ['build:deep'], capabilityMappings: {} });
  assert.equal(empty.orders.length, 1);
  assert.deepEqual(empty.orders[0]!.capabilities, ['build:deep', 'wise:deep']);
  assert.equal(empty.orders[0]!.reroutedFrom, undefined);
});

test('capability mapping: the mapping applies BEFORE the modifier composes', () => {
  // The whole point of keying on the authored name: ONE entry serves every
  // grade, because the modifier is attached after the substitution.
  const { engine } = makeEngine([codingDef()]);
  const wf = engine.createInstance('coding', { modifier: 'deep' });

  const t = engine.tick(wf, {
    now: 0,
    capabilities: ['repo-a-flow.coding:deep'],
    capabilityMappings: { coding: 'repo-a-flow.coding' },
  });

  assert.equal(t.orders.length, 1);
  const order = t.orders[0]!;
  assert.deepEqual(order.capabilities, ['repo-a-flow.coding:deep']);
  assert.ok(!order.capabilities!.includes('coding:deep'), 'not composed from the authored name');
  assert.ok(!order.capabilities!.includes('repo-a-flow.coding'), 'not mapped after composition either');
  assert.equal(order.reroutedFrom, undefined, 'a mapping is not a reroute');
  assert.equal(order.modifier, 'deep');
});

test('capability mapping: the filter and the stamped order apply the same mapping', () => {
  // A crew presenting the PRE-mapping capability must not claim: what is
  // matched is what gets stamped, or a shift would receive an order carrying a
  // capability it never agreed to serve. This is what pins the filter site and
  // the stamp site against drifting apart.
  const { engine } = makeEngine([codingDef()]);
  const wf = engine.createInstance('coding', { modifier: 'deep' });

  const t = engine.tick(wf, {
    now: 0,
    capabilities: ['coding:deep'],
    matchModes: { 'repo-a-flow.coding:deep': 'exact' },
    capabilityMappings: { coding: 'repo-a-flow.coding' },
  });

  assert.equal(t.orders.length, 0);
  assert.equal(t.deferred.filter((d) => d.reason === 'capability-mismatch').length, 1);
});

test('capability mapping: a mapping and a reroute coexist in one tick, in that order', () => {
  // The rewrite is keyed by the POST-mapping composed string, and the reroute
  // record it leaves is the post-mapping, pre-rewrite offer.
  const { engine, store } = makeEngine([codingDef()]);
  const wf = engine.createInstance('coding', { modifier: 'express' });

  const t = engine.tick(wf, {
    now: 0,
    capabilities: ['repo-a-flow.coding:standard'],
    capabilityMappings: { coding: 'repo-a-flow.coding' },
    capabilityRewrites: { 'repo-a-flow.coding:express': 'repo-a-flow.coding:standard' },
  });

  assert.equal(t.orders.length, 1);
  const order = t.orders[0]!;
  assert.deepEqual(order.capabilities, ['repo-a-flow.coding:standard'], 'served capability');
  assert.deepEqual(order.reroutedFrom, ['repo-a-flow.coding:express'], 'post-mapping, pre-rewrite');
  assert.equal(order.modifier, 'express', 'neither pass rewrites the grade that was asked for');
  assert.equal(store.getWorkflow(wf)?.modifier, 'express', 'the stored run record is untouched');
});

test('capability mapping: an unmapped authored capability in a partly-mapped def passes through', () => {
  const { engine } = makeEngine([gradedDef()]);
  const wf = engine.createInstance('graded', { modifier: 'deep' });

  const t = engine.tick(wf, {
    now: 0,
    capabilities: ['repo-a-flow.build:deep', 'wise:deep'],
    capabilityMappings: { build: 'repo-a-flow.build' },
  });

  assert.equal(t.orders.length, 1);
  assert.deepEqual(t.orders[0]!.capabilities, ['repo-a-flow.build:deep', 'wise:deep']);
});

// A calls: pair whose child authors the bare name a mapping scopes. Separate
// from childLabeledDef/parentCallsDef so neither test perturbs the other.
const mappedChildDef: WorkflowDef = {
  ...def(
    'mappedChild',
    [],
    [step({ name: 'runner', produces: ['outcome'], capabilities: ['coding'] })],
  ),
  outputs: ['outcome'],
};

const mappedParentDef: WorkflowDef = def(
  'mappedParent',
  [],
  [
    {
      ...step({ name: 'deliver', produces: ['delivered'] }),
      calls: 'mappedChild',
      callsInputs: {},
      consumes: [],
    } as StepDef,
  ],
);

test('capability mapping: the deep tick threads the mapping into a calls: child', () => {
  // The descent re-passes every routing input explicitly and each one defaults
  // to {} in the signature, so an omitted argument there type-checks silently.
  // Only a real deep tick catches it.
  const { engine, store } = makeEngine([mappedChildDef, mappedParentDef]);
  const parentWf = engine.createInstance('mappedParent');
  const mappings = { coding: 'repo-a-flow.coding' };

  // A crew presenting the PRE-mapping name must not claim the child's runner.
  const t1 = engine.tick(parentWf, { now: 0, capabilities: ['coding'], capabilityMappings: mappings });
  const child = store.findChildByParent(parentWf, 'delivered');
  assert.ok(child, 'child instance is spawned regardless of the capability filter');
  assert.ok(t1.orders.every((o) => o.step !== 'runner'), 'the unmapped name does not claim the child runner');
  const mismatch = t1.deferred.find((d) => d.reason === 'capability-mismatch' && d.step === 'runner');
  assert.ok(mismatch, 'the child runner is reported deferred');
  assert.equal(mismatch!.workflow, child!.id, 'the deferral is stamped with the child workflow id');

  // A crew presenting the MAPPED name claims it, and the child's order carries
  // the mapped capability — proving the map reached the descended frame.
  const t2 = engine.tick(parentWf, {
    now: 1,
    capabilities: ['repo-a-flow.coding'],
    capabilityMappings: mappings,
  });
  const runnerOrder = t2.orders.find((o) => o.step === 'runner');
  assert.ok(runnerOrder, 'the mapped name claims the child runner');
  assert.equal(runnerOrder!.workflow, child!.id);
  assert.deepEqual(runnerOrder!.capabilities, ['repo-a-flow.coding']);
});

test('scoped resolution binds exact step meaning and generation; explicit no-op wins', () => {
  const DefRef = { bundleDigest: 'a'.repeat(64), workflowName: 'flow' };
  const identity = { DefRef, step: 'B', meaningDigest: 'b'.repeat(64), evidenceGeneration: 'c'.repeat(64) };
  const scopedMappings = [{ ...identity, authored: 'work', target: 'special' }];
  const resolved = resolveStepCapabilities({ ...identity, authored: ['work', 'work'], scopedMappings,
    legacyMappings: { work: 'legacy' }, modifier: 'deep', rewrites: { 'special:deep': 'served' },
    crewStamps: { served: ['right'], 'legacy:deep': ['wrong'] }, revision: 'r1' });
  assert.deepEqual(resolved.capabilities, ['served']);
  assert.deepEqual(resolved.crews, ['right']);
  assert.deepEqual(resolved.reroutedFrom, ['special:deep']);
  assert.ok(Object.isFrozen(resolved));
  assert.ok(Object.isFrozen(resolved.capabilities));
  const noOp = resolveStepCapabilities({ ...identity, authored: ['work', 'work'], scopedMappings,
    explicitMappings: { work: 'work' }, legacyMappings: { work: 'legacy' }, revision: 'r1' });
  assert.deepEqual(noOp.capabilities, ['work', 'work']);
  for (const changed of [{ step: 'A' }, { DefRef: { ...DefRef, workflowName: 'child' } },
    { meaningDigest: 'd'.repeat(64) }, { evidenceGeneration: 'e'.repeat(64) }]) {
    const other = resolveStepCapabilities({ ...identity, ...changed, authored: ['work'], scopedMappings,
      legacyMappings: { work: 'legacy' }, revision: 'r1' });
    assert.deepEqual(other.capabilities, ['legacy']);
  }
  assert.deepEqual(resolveStepCapabilities({ ...identity, authored: ['constructor', 'toString', 'constructor'],
    explicitMappings: {}, legacyMappings: {}, revision: 'r1' }).capabilities, ['constructor', 'toString', 'constructor']);
});

// ---- capability pattern grammar (wildcards, not regex) ----------------------

test('parseCapabilityPattern accepts exact, trailing-* prefix, and * catch-all', () => {
  assert.deepEqual(parseCapabilityPattern(CAPABILITY_WILDCARD), { raw: '*', kind: 'wildcard', prefix: '' });
  assert.deepEqual(parseCapabilityPattern('build:*'), { raw: 'build:*', kind: 'prefix', prefix: 'build:' });
  assert.deepEqual(parseCapabilityPattern('pstack.*'), { raw: 'pstack.*', kind: 'prefix', prefix: 'pstack.' });
  assert.deepEqual(parseCapabilityPattern('build:deep'), { raw: 'build:deep', kind: 'exact', prefix: 'build:deep' });
  assert.equal(isWildcardCapabilityPattern('*'), true);
  assert.equal(isWildcardCapabilityPattern('build:*'), true);
  assert.equal(isWildcardCapabilityPattern('build:deep'), false);
});

test('parseCapabilityPattern rejects regex syntax, mid-string *, repeated *, and invalid whitespace', () => {
  const invalid = ['', '   ', ' build', 'build ', 'build\n', '**', 'build:**', '*build', 'build:*:deep', 'build?', 'build[a-z]', 'build(a|b)', '^build$', 'build+'];
  for (const raw of invalid) {
    assert.throws(() => parseCapabilityPattern(raw), CapabilityPatternError, `expected reject for ${JSON.stringify(raw)}`);
    assert.equal(isValidCapabilityPattern(raw), false, JSON.stringify(raw));
  }
});

test('capabilityPatternMatches and selectBestCapabilityPattern follow exact > longest prefix > *', () => {
  assert.equal(capabilityPatternMatches('*', 'anything:deep'), true);
  assert.equal(capabilityPatternMatches('build:*', 'build:deep'), true);
  assert.equal(capabilityPatternMatches('build:*', 'build'), false);
  assert.equal(capabilityPatternMatches('pstack.*', 'pstack.build:deep'), true);
  assert.equal(capabilityPatternMatches('pstack.*', 'other.build:deep'), false);

  const patterns = ['*', 'pstack.*', 'pstack.build:*', 'pstack.build:deep'].map((pattern) => ({ pattern, value: pattern }));
  assert.equal(selectBestCapabilityPattern(patterns, 'pstack.build:deep')?.value, 'pstack.build:deep');
  assert.equal(selectBestCapabilityPattern(patterns, 'pstack.build:express')?.value, 'pstack.build:*');
  assert.equal(selectBestCapabilityPattern(patterns, 'pstack.review:deep')?.value, 'pstack.*');
  assert.equal(selectBestCapabilityPattern(patterns, 'other:deep')?.value, '*');

  const pLong = parseCapabilityPattern('pstack.build:*');
  const pShort = parseCapabilityPattern('pstack.*');
  const pWild = parseCapabilityPattern('*');
  assert.ok(compareCapabilityPatternSpecificity(pLong, pShort) > 0);
  assert.ok(compareCapabilityPatternSpecificity(pShort, pWild) > 0);
});

test('claimMatches supports caller * and trailing-* prefix patterns', () => {
  assert.equal(claimMatches(['build:deep'], ['*'], { 'build:deep': 'exact' }), true);
  assert.equal(claimMatches(['build:deep'], ['build:*'], { 'build:deep': 'exact' }), true);
  assert.equal(claimMatches(['review:deep'], ['build:*'], { 'review:deep': 'exact' }), false);
  assert.equal(claimMatches(['pstack.build:deep'], ['pstack.*'], { 'pstack.build:deep': 'exact' }), true);
  assert.equal(claimMatches(['build:deep'], ['**'], { 'build:deep': 'exact' }), false);
});

test('authored workflow steps forbid * in capabilities', () => {
  assert.throws(
    () => buildDef({
      name: 'wildcard-authored',
      inputs: [{ name: 'in' }],
      steps: [{ name: 'run', consumes: ['in'], produces: ['out'], capabilities: ['*'] }],
    }),
    /must not contain '\*'/u,
  );
  assert.throws(
    () => buildDef({
      name: 'prefix-authored',
      inputs: [{ name: 'in' }],
      steps: [{ name: 'run', consumes: ['in'], produces: ['out'], capabilities: ['build*'] }],
    }),
    /must not contain '\*'/u,
  );
});
