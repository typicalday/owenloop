import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CallsProjectionError } from '../src/calls-inputs.ts';
import { finalizeDefs, parseDef } from '../src/defs.ts';
import { Engine } from '../src/engine.ts';
import { openStore } from '../src/store.ts';
import type { Store } from '../src/store.ts';
import type { InvocationCandidate, WorkflowDef } from '../src/types.ts';
import { installBundleFixture, writeBundleSource } from './helpers/store-fixture.ts';
import { withWorkflowSnapshotStoreGuard } from '../src/store/snapshot-guard.ts';
import { loadCasDefs, verifyInvocationDefinition } from '../src/store/def-source.ts';

function makeEngine(defsList: WorkflowDef[], db = ':memory:') {
  const byName = finalizeDefs(new Map(defsList.map((d) => [d.name, d])));
  const store = openStore(db);
  const engine = new Engine(store, (name) => {
    const d = byName.get(name);
    if (!d) throw new Error(`unknown def: ${name}`);
    return d;
  });
  return { engine, store, byName };
}

test('calls projection: end-to-end CommandReceipt payload.target -> child target with workdirFrom', () => {
  const child = parseDef({
    name: 'child-workdir',
    inputs: [{
      name: 'target',
      seedOwed: true,
      schema: {
        type: 'object',
        required: ['rootPath'],
        properties: { rootPath: { type: 'string', minLength: 1 } },
      },
    }],
    steps: [{
      name: 'build',
      consumes: ['target'],
      workdirFrom: 'target.rootPath',
      produces: ['artifact'],
      body: 'Build in target workdir.',
      terminal: true,
    }],
    outputs: ['artifact'],
  });

  const parent = parseDef({
    name: 'parent-receipt',
    inputs: [{ name: 'proposal', seedOwed: true }],
    steps: [
      {
        name: 'prep',
        consumes: ['proposal'],
        produces: ['prep'],
        body: 'Prepare target workspace.',
      },
      {
        name: 'run-child',
        calls: 'child-workdir',
        inputs: { target: { from: 'prep', path: 'payload.target' } },
        produces: ['delivered'],
      },
      {
        name: 'finish',
        consumes: ['delivered'],
        produces: ['done'],
        body: 'Finish.',
        terminal: true,
      },
    ],
    outputs: ['done'],
  });

  const { engine, store } = makeEngine([child, parent]);
  const parentWf = engine.createInstance('parent-receipt', { provide: { proposal: { id: 1 } } });

  // Discharge prep with a CommandReceipt-shaped payload containing payload.target.
  const t1 = engine.tick(parentWf, { deep: false });
  const prepOrder = t1.orders.find((o) => o.step === 'prep')!;
  assert.ok(prepOrder);
  engine.green(parentWf, prepOrder.run, 'prep', {
    kind: 'command-receipt',
    exitCode: 0,
    payload: {
      target: { rootPath: '/tmp/projected-workdir' },
      unrelated: 'ignored',
    },
  });
  engine.close(parentWf, prepOrder.run);

  // Deep tick spawns child with projected `target` and emits child order with resolved workdir.
  const t2 = engine.tick(parentWf, { deep: true });
  const childRow = store.findChildByParent(parentWf, 'delivered');
  assert.ok(childRow, 'child workflow spawned');
  assert.deepEqual(store.getArtifact(childRow.id, 'target')?.value, { rootPath: '/tmp/projected-workdir' });

  const buildOrder = t2.orders.find((o) => o.workflow === childRow.id && o.step === 'build');
  assert.ok(buildOrder, 'child build order emitted');
  assert.equal(buildOrder.workdir, '/tmp/projected-workdir');
  assert.deepEqual(buildOrder.consumes.target, { rootPath: '/tmp/projected-workdir' });

  engine.green(childRow.id, buildOrder.run, 'artifact', { ok: true });
  engine.close(childRow.id, buildOrder.run);

  // Next tick publishes child outcome onto parent `delivered` and emits `finish`.
  const t3 = engine.tick(parentWf, { deep: true });
  assert.equal(store.getArtifact(parentWf, 'delivered')?.acceptance, 'green');
  assert.deepEqual(store.getArtifact(parentWf, 'delivered')?.value, { ok: true });
  const finishOrder = t3.orders.find((o) => o.workflow === parentWf && o.step === 'finish');
  assert.ok(finishOrder);
  store.close();
});

test('calls projection: multi-segment path and multiple child inputs projecting from the same parent artifact', () => {
  const child = parseDef({
    name: 'child-multi',
    inputs: [
      { name: 'target', seedOwed: true },
      { name: 'config', seedOwed: true },
    ],
    steps: [{
      name: 'train',
      consumes: ['target', 'config'],
      produces: ['model'],
      body: 'Train.',
      terminal: true,
    }],
    outputs: ['model'],
  });

  const parent = parseDef({
    name: 'parent-multi',
    inputs: [{ name: 'prep', seedOwed: true }],
    steps: [{
      name: 'delegate',
      calls: 'child-multi',
      inputs: {
        target: { from: 'prep', path: 'a.b.c' },
        config: { from: 'prep', path: 'payload.trainConfig' },
      },
      produces: ['trained'],
    }],
    outputs: ['trained'],
  });

  const { engine, store } = makeEngine([child, parent]);
  const parentWf = engine.createInstance('parent-multi', {
    provide: {
      prep: {
        a: { b: { c: { rootPath: '/tmp/deep' } } },
        payload: { trainConfig: { lr: 0.001, epochs: 3 } },
      },
    },
  });

  const t1 = engine.tick(parentWf, { deep: true });
  const childRow = store.findChildByParent(parentWf, 'trained')!;
  assert.ok(childRow);
  assert.deepEqual(store.getArtifact(childRow.id, 'target')?.value, { rootPath: '/tmp/deep' });
  assert.deepEqual(store.getArtifact(childRow.id, 'config')?.value, { lr: 0.001, epochs: 3 });

  const trainOrder = t1.orders.find((o) => o.workflow === childRow.id)!;
  engine.green(childRow.id, trainOrder.run, 'model', { loss: 0.1 });
  engine.close(childRow.id, trainOrder.run);
  engine.tick(parentWf, { deep: true });

  const trainedArt = store.getArtifact(parentWf, 'trained')!;
  assert.equal(trainedArt.acceptance, 'green');
  assert.equal(trainedArt.fingerprint?.prep, 1);
  store.close();
});

test('calls projection: child input JSON schema validation enforces schema on projected object and bumps schemaRejects', () => {
  const child = parseDef({
    name: 'child-strict',
    inputs: [{
      name: 'target',
      seedOwed: true,
      schema: {
        type: 'object',
        required: ['rootPath'],
        properties: { rootPath: { type: 'string' } },
      },
    }],
    steps: [{ name: 'work', consumes: ['target'], produces: ['res'], body: 'Work.', terminal: true }],
    outputs: ['res'],
  });

  const parent = parseDef({
    name: 'parent-strict',
    inputs: [{ name: 'prep', seedOwed: true }],
    steps: [{
      name: 'delegate',
      calls: 'child-strict',
      inputs: { target: { from: 'prep', path: 'payload.target' } },
      produces: ['out'],
    }],
    outputs: ['out'],
  });

  const { engine, store } = makeEngine([child, parent]);
  const parentWf = engine.createInstance('parent-strict', {
    provide: { prep: { payload: { target: { rootPath: 999 } } } },
  });

  engine.tick(parentWf, { deep: false });
  assert.equal(store.findChildByParent(parentWf, 'out'), undefined, 'no orphan child on schema refusal');
  const out = store.getArtifact(parentWf, 'out')!;
  assert.equal(out.acceptance, 'rejected');
  assert.equal(out.schemaRejects, 1);
  assert.equal(out.reasons.at(-1)?.kind, 'validation');

  // Updating parent gate to a schema-valid projected object recovers automatically.
  engine.provideInput(parentWf, 'prep', { payload: { target: { rootPath: '/valid' } } });
  const t2 = engine.tick(parentWf, { deep: true });
  const childRow = store.findChildByParent(parentWf, 'out')!;
  assert.ok(childRow);
  assert.deepEqual(store.getArtifact(childRow.id, 'target')?.value, { rootPath: '/valid' });
  const workOrder = t2.orders.find((o) => o.workflow === childRow.id)!;
  assert.ok(workOrder);
  store.close();
});

test('calls projection: spawn & re-provide projection failures roll back cleanly, keep schemaRejects=0, block unmoved gate, and recover on moved gate (including revert)', () => {
  const child = parseDef({
    name: 'child-proj-err',
    inputs: [{ name: 'target', seedOwed: true }],
    steps: [{ name: 'work', consumes: ['target'], produces: ['res'], body: 'Work.', terminal: true }],
    outputs: ['res'],
  });
  const parent = parseDef({
    name: 'parent-proj-err',
    inputs: [{ name: 'prep', seedOwed: true }],
    steps: [{
      name: 'delegate',
      calls: 'child-proj-err',
      inputs: { target: { from: 'prep', path: 'payload.target' } },
      produces: ['out'],
    }],
    outputs: ['out'],
  });

  const { engine, store } = makeEngine([child, parent]);

  // Spawn-time projection failure: missing key, non-object intermediate, scalar/array/null leaves.
  for (const badPayload of [
    { payload: {} },
    { payload: 'not-an-object' },
    { payload: { target: 'scalar-leaf' } },
    { payload: { target: ['array-leaf'] } },
    { payload: { target: null } },
  ]) {
    const wf = engine.createInstance('parent-proj-err', { provide: { prep: badPayload } });
    engine.tick(wf, { deep: false });
    assert.equal(store.findChildByParent(wf, 'out'), undefined, 'no orphan child on spawn projection failure');
    const out = store.getArtifact(wf, 'out')!;
    assert.equal(out.acceptance, 'rejected');
    assert.equal(out.schemaRejects, 0, 'projection failure must not bump schemaRejects');
    assert.equal(out.reasons.at(-1)?.kind, 'structural');
    const reasonCount = out.reasons.length;

    // Repeated ticks while gate is unmoved must not double-reject.
    engine.tick(wf, { deep: true });
    assert.equal(store.getArtifact(wf, 'out')!.reasons.length, reasonCount);
    assert.equal(store.findChildByParent(wf, 'out'), undefined);
  }

  // Spawn failure followed by moved-gate recovery -> child spawns, runs, and parent greens.
  const wf = engine.createInstance('parent-proj-err', { provide: { prep: { payload: {} } } });
  engine.tick(wf, { deep: true });
  assert.equal(store.getArtifact(wf, 'out')?.acceptance, 'rejected');
  assert.equal(store.findChildByParent(wf, 'out'), undefined);

  engine.provideInput(wf, 'prep', { payload: { target: { rootPath: '/v1' } } });
  const tRec = engine.tick(wf, { deep: true });
  const childRow = store.findChildByParent(wf, 'out')!;
  assert.ok(childRow, 'spawn succeeded after gate moved to valid value');
  assert.equal(store.getArtifact(wf, 'out')?.acceptance, 'owed');
  const workOrder1 = tRec.orders.find((o) => o.workflow === childRow.id)!;
  assert.ok(workOrder1);
  engine.green(childRow.id, workOrder1.run, 'res', { built: '/v1' });
  engine.close(childRow.id, workOrder1.run);
  engine.tick(wf, { deep: true });
  assert.equal(store.getArtifact(wf, 'out')?.acceptance, 'green');
  assert.deepEqual(store.getArtifact(wf, 'out')?.value, { built: '/v1' });

  // Re-provide-time projection failure: parent updates prep to bad value.
  engine.provideInput(wf, 'prep', { payload: { target: 42 } });
  engine.tick(wf, { deep: true });
  const outBad = store.getArtifact(wf, 'out')!;
  assert.equal(outBad.acceptance, 'rejected');
  assert.equal(outBad.schemaRejects, 0);
  // Child input must remain unchanged (atomic rollback).
  assert.deepEqual(store.getArtifact(childRow.id, 'target')?.value, { rootPath: '/v1' });

  // While unmoved, B3 keeps deep tick from descending or double-rejecting.
  const reasonsBefore = outBad.reasons.length;
  const blockedTick = engine.tick(wf, { deep: true });
  assert.equal(blockedTick.orders.length, 0);
  assert.equal(store.getArtifact(wf, 'out')!.reasons.length, reasonsBefore);

  // Moved-gate recovery REVERTING to the prior valid value ({ rootPath: '/v1' }):
  // child input is already deepEqual and child is already done, yet parent must
  // clear `rejected` -> `owed` and immediately re-publish `green` (no stall at STEP 6).
  engine.provideInput(wf, 'prep', { payload: { target: { rootPath: '/v1' } } });
  engine.tick(wf, { deep: true });
  assert.equal(store.getArtifact(wf, 'out')?.acceptance, 'green');
  assert.deepEqual(store.getArtifact(wf, 'out')?.value, { built: '/v1' });
  store.close();
});

test('calls projection: B2 concurrent gate advance discards stale CallsProjectionError refusal without stamping or firing reject events', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-b2-proj-discard-'));
  const dbPath = join(dir, 'concurrent.db');
  try {
    const child = parseDef({
      name: 'child-b2',
      inputs: [{ name: 'target', seedOwed: true }],
      steps: [{ name: 'work', consumes: ['target'], produces: ['res'], body: 'Work.', terminal: true }],
      outputs: ['res'],
    });
    const parent = parseDef({
      name: 'parent-b2',
      inputs: [{ name: 'prep', seedOwed: true }],
      steps: [{
        name: 'delegate',
        calls: 'child-b2',
        inputs: { target: { from: 'prep', path: 'payload.target' } },
        produces: ['out'],
      }],
      outputs: ['out'],
    });

    const byName = finalizeDefs(new Map([child, parent].map((d) => [d.name, d])));
    const resolver = (name: string): WorkflowDef => {
      const d = byName.get(name);
      if (!d) throw new Error(`no def: ${name}`);
      return d;
    };
    const store1 = openStore(dbPath);
    const store2 = openStore(dbPath);
    const engine1 = new Engine(store1, resolver);
    const engine2 = new Engine(store2, resolver);

    const parentWf = engine1.createInstance('parent-b2', {
      provide: { prep: { payload: { target: { rootPath: '/v1' } } } },
    });
    engine1.tick(parentWf, { deep: false });
    const childRow = store1.findChildByParent(parentWf, 'out')!;
    assert.ok(childRow);

    // Advance gate directly in SQLite (without triggering provideInput's inline maintainCalls)
    // to a projection-breaking value so engine1's tick throws CallsProjectionError.
    const prepBad = store1.getArtifact(parentWf, 'prep')!;
    store1.putArtifact({ ...prepBad, version: prepBad.version + 1, value: { payload: { target: 'not-an-object' } } });

    let e1RejectEvents = 0;
    const unsub = engine1.subscribe((e) => {
      if (e.type === 'commit' && e.workflow === parentWf && e.path === 'out' && e.action === 'reject') {
        e1RejectEvents++;
      }
    });

    let sawProjectionErr = false;
    let yCommitted = false;
    const origTx = store1.tx.bind(store1);
    (store1 as unknown as { tx: Store['tx'] }).tx = (<T,>(fn: () => T): T => {
      if (sawProjectionErr && !yCommitted) {
        yCommitted = true;
        const prepCur = store2.getArtifact(parentWf, 'prep')!;
        store2.putArtifact({
          ...prepCur,
          version: prepCur.version + 1,
          value: { payload: { target: { rootPath: '/v2-valid' } } },
        });
      }
      try {
        return origTx(fn);
      } catch (err) {
        if (err instanceof CallsProjectionError) sawProjectionErr = true;
        throw err;
      }
    }) as Store['tx'];

    engine1.tick(parentWf, { deep: false });
    (store1 as unknown as { tx: Store['tx'] }).tx = origTx;
    unsub();

    assert.equal(sawProjectionErr, true, 'engine1 hit CallsProjectionError');
    assert.equal(yCommitted, true, 'engine2 committed concurrent valid gate before recording tx');
    assert.notEqual(store1.getArtifact(parentWf, 'out')?.acceptance, 'rejected', 'stale projection refusal discarded');
    assert.equal(e1RejectEvents, 0, 'no reject event fired on discarded refusal');

    // Subsequent tick provisions the valid v2 projected value cleanly.
    engine1.tick(parentWf, { deep: false });
    assert.deepEqual(store1.getArtifact(childRow.id, 'target')?.value, { rootPath: '/v2-valid' });

    store1.close();
    store2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('calls projection: projected field change cascades invalidation, while unrelated parent sibling change preserves child consistency without re-provide', () => {
  const child = parseDef({
    name: 'child-cascade',
    inputs: [{ name: 'target', seedOwed: true }],
    steps: [{ name: 'work', consumes: ['target'], produces: ['res'], body: 'Work.' }],
    outputs: ['res'],
  });
  const parent = parseDef({
    name: 'parent-cascade',
    inputs: [{ name: 'prep', seedOwed: true }],
    steps: [
      {
        name: 'delegate',
        calls: 'child-cascade',
        inputs: { target: { from: 'prep', path: 'payload.target' } },
        produces: ['out'],
      },
      {
        name: 'downstream',
        consumes: ['out'],
        produces: ['summary'],
        body: 'Summarize.',
      },
    ],
    outputs: ['summary'],
  });

  const { engine, store } = makeEngine([child, parent]);
  const parentWf = engine.createInstance('parent-cascade', {
    provide: {
      prep: {
        payload: { target: { rootPath: '/v1' }, note: 'first' },
      },
    },
  });

  const t1 = engine.tick(parentWf, { deep: true });
  const childRow = store.findChildByParent(parentWf, 'out')!;
  const workOrder1 = t1.orders.find((o) => o.workflow === childRow.id)!;
  engine.green(childRow.id, workOrder1.run, 'res', { built: '/v1' });
  engine.close(childRow.id, workOrder1.run);

  const t2 = engine.tick(parentWf, { deep: true });
  const downOrder1 = t2.orders.find((o) => o.workflow === parentWf && o.step === 'downstream')!;
  engine.green(parentWf, downOrder1.run, 'summary', { s: 'v1' });
  engine.close(parentWf, downOrder1.run);
  assert.equal(store.getArtifact(parentWf, 'summary')?.acceptance, 'green');
  const childTargetVersionBefore = store.getArtifact(childRow.id, 'target')!.version;

  // 1) Mutate an UNRELATED sibling field on parent `prep` (projected payload.target stays deepEqual).
  engine.provideInput(parentWf, 'prep', {
    payload: { target: { rootPath: '/v1' }, note: 'second-unrelated' },
  });
  const tSibling = engine.tick(parentWf, { deep: true });
  assert.equal(
    store.getArtifact(childRow.id, 'target')!.version,
    childTargetVersionBefore,
    'unrelated parent sibling change must not re-provide child input',
  );
  assert.equal(tSibling.orders.length, 0, 'no spurious child or downstream orders on unrelated sibling change');
  assert.equal(store.getArtifact(parentWf, 'out')?.acceptance, 'green');

  // 2) Mutate the PROJECTED nested field (`payload.target.rootPath`).
  engine.provideInput(parentWf, 'prep', {
    payload: { target: { rootPath: '/v2' }, note: 'second-unrelated' },
  });
  const tChanged = engine.tick(parentWf, { deep: true });
  assert.equal(
    store.getArtifact(childRow.id, 'target')!.version,
    childTargetVersionBefore + 1,
    'projected field mutation bumps child input version',
  );
  assert.deepEqual(store.getArtifact(childRow.id, 'target')!.value, { rootPath: '/v2' });
  // Parent `out` and `downstream` `summary` are re-armed/invalidated; child worker re-runs.
  assert.equal(store.getArtifact(parentWf, 'out')?.acceptance, 'owed');
  assert.notEqual(store.getArtifact(parentWf, 'summary')?.acceptance, 'green');
  const workOrder2 = tChanged.orders.find((o) => o.workflow === childRow.id && o.step === 'work');
  assert.ok(workOrder2, 'child work step re-armed after projected field change');
  store.close();
});

test('calls projection: callsInterface invocation selection emits projected InvocationEvidence and returns evidence-not-ready on bad projection', async () => {
  const childYaml = `name: impl-proj
x:
  implements: [{name: proj.runner, version: '1'}]
inputs: [{name: target, seedOwed: true, schema: true}]
steps:
  - name: work
    consumes: [target]
    produces: [{name: result, schema: true}]
    terminal: true
outputs: [result]
`;
  const installed = await installBundleFixture({
    sourceDir: writeBundleSource({ name: 'impl-proj', workflow: childYaml }),
  });

  const parentDef: WorkflowDef = {
    ...parseDef({
      name: 'parent-invocation-proj',
      inputs: [{ name: 'prep', seedOwed: true }],
      steps: [{
        name: 'select',
        callsInterface: {
          name: 'proj.runner',
          version: '1',
          selection: 'invocation',
          signature: {
            inputs: [{ name: 'target', schema: true }],
            outputs: [{ name: 'result', schema: true }],
          },
          policy: { name: 'deterministic', version: '1', config: {} },
        },
        inputs: { target: { from: 'prep', path: 'payload.target' } },
        produces: ['chosen'],
      }],
      outputs: ['chosen'],
    }),
    bundleDigest: '1'.repeat(64),
  };

  const casDefs = new Map(loadCasDefs({ globalRoot: installed.root, warn: () => {} }).map((r) => [r.key, r.def]));
  casDefs.set(parentDef.name, parentDef);
  const defs = finalizeDefs(casDefs);
  const store = openStore(':memory:');
  const engine = new Engine(store, (name) => {
    const d = defs.get(name);
    if (!d) throw new Error(`unknown def: ${name}`);
    return d;
  }, {
    invocationAuthority: {
      verifyDefinition: (d, target) => d.name === 'parent-invocation-proj' ? true : verifyInvocationDefinition(d, target),
      withDefinitions: withWorkflowSnapshotStoreGuard,
    },
  });

  const candidate: InvocationCandidate = {
    target: 'impl-proj/impl-proj@1.0.0',
    DefRef: { bundleDigest: installed.result.digest, workflowName: 'impl-proj' },
  };

  const wf = engine.createInstance('parent-invocation-proj');

  // Bad projection (missing payload.target) -> non-stalling evidence-not-ready without throwing.
  engine.provideInput(wf, 'prep', { payload: {} });
  assert.deepEqual(
    engine.decisionSnapshot(wf, 'chosen', [candidate]),
    { kind: 'evidence-not-ready', paths: ['prep'] },
  );

  // Non-plain-object leaf (scalar) -> non-stalling evidence-not-ready without throwing.
  engine.provideInput(wf, 'prep', { payload: { target: 'scalar' } });
  assert.deepEqual(
    engine.decisionSnapshot(wf, 'chosen', [candidate]),
    { kind: 'evidence-not-ready', paths: ['prep'] },
  );

  // Valid projection -> ready snapshot carries exact InvocationEvidence with parentPath=from and value=projected object.
  engine.provideInput(wf, 'prep', { payload: { target: { rootPath: '/tmp/invoked' } } });
  const snapRes = engine.decisionSnapshot(wf, 'chosen', [candidate]);
  assert.equal(snapRes.kind, 'ready', JSON.stringify(snapRes));
  if (snapRes.kind !== 'ready') throw new Error('expected ready');
  assert.deepEqual(snapRes.snapshot.evidence, [{
    childInput: 'target',
    parentPath: 'prep',
    version: 3,
    value: { rootPath: '/tmp/invoked' },
  }]);

  // Apply choice, tick deep, and verify the bound child receives the projected target object.
  const applied = engine.applyChoice(snapRes.snapshot, candidate);
  assert.equal(applied.kind, 'bound', JSON.stringify(applied));
  if (applied.kind !== 'bound') throw new Error('expected bound');
  const t = engine.tick(wf, { deep: true });
  const childRow = store.findChildByInvocation(applied.binding.id)!;
  assert.ok(childRow);
  assert.deepEqual(store.getArtifact(childRow.id, 'target')?.value, { rootPath: '/tmp/invoked' });
  const workOrder = t.orders.find((o) => o.workflow === childRow.id)!;
  assert.ok(workOrder);
  engine.green(childRow.id, workOrder.run, 'result', { done: true });
  engine.close(childRow.id, workOrder.run);
  engine.tick(wf, { deep: true });
  assert.equal(store.getArtifact(wf, 'chosen')?.acceptance, 'green');
  assert.deepEqual(store.getArtifact(wf, 'chosen')?.value, { done: true });
  store.close();
});
