import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  CALLS_INPUT_PROJECTION_FEATURE,
  CallsProjectionError,
  callsGateStems,
  callsInputStem,
  defUsesCallsInputProjection,
  isCallsInputProjection,
  isPlainObject,
  parseCallsInputBinding,
  parseProjectionPath,
  resolveCallsInputValue,
  validateCallsInputBinding,
  type CallsInputBinding,
  type WorkflowDef,
} from '../src/index.ts';

describe('calls-inputs pure module & index re-exports', () => {
  it('exports the feature constant and CallsProjectionError shape via src/index.ts', () => {
    assert.equal(CALLS_INPUT_PROJECTION_FEATURE, 'calls-input-projection.v1');
    const err = new CallsProjectionError('target', 'prep', 'payload.target', 'missing key');
    assert.ok(err instanceof Error);
    assert.equal(err.name, 'CallsProjectionError');
    assert.equal(err.childInput, 'target');
    assert.equal(err.from, 'prep');
    assert.equal(err.path, 'payload.target');
    assert.equal(err.detail, 'missing key');
    assert.equal(err.gateFingerprint, undefined);
    err.gateFingerprint = { prep: 3 };
    assert.deepEqual(err.gateFingerprint, { prep: 3 });
  });

  it('passes bare string bindings through verbatim without normalizing to objects', () => {
    const binding = parseCallsInputBinding('proposal', 'test.inputs.proposal');
    assert.equal(typeof binding, 'string');
    assert.equal(binding, 'proposal');
    assert.equal(isCallsInputProjection(binding), false);
    assert.equal(callsInputStem(binding), 'proposal');
    assert.equal(validateCallsInputBinding(binding, 'test'), null);
  });

  it('parses closed { from, path } bindings in canonical { from, path } key order', () => {
    const raw = { path: 'payload.target', from: 'prep' };
    const binding = parseCallsInputBinding(raw, 'step.inputs.target');
    assert.equal(isCallsInputProjection(binding), true);
    assert.deepEqual(binding, { from: 'prep', path: 'payload.target' });
    assert.deepEqual(Object.keys(binding as object), ['from', 'path']);
    assert.equal(
      JSON.stringify(binding),
      '{"from":"prep","path":"payload.target"}',
    );
    assert.equal(callsInputStem(binding), 'prep');
    assert.equal(validateCallsInputBinding(binding, 'step.inputs.target'), null);
  });

  it('rejects malformed bindings: extra keys, missing keys, non-strings, empty from, arrays, null, class instances', () => {
    const badInputs: unknown[] = [
      '',
      '   ',
      null,
      undefined,
      42,
      true,
      ['prep', 'payload.target'],
      new Date(),
      new Map(),
      {},
      { from: 'prep' },
      { path: 'payload.target' },
      { from: '', path: 'payload.target' },
      { from: '   ', path: 'payload.target' },
      { from: 123, path: 'payload.target' },
      { from: 'prep', path: 123 },
      { from: 'prep', path: 'payload.target', extra: true },
      { from: 'prep', path: 'payload.target', default: {} },
    ];
    for (const raw of badInputs) {
      assert.throws(() => parseCallsInputBinding(raw, 'ctx'), /ctx:/);
      assert.notEqual(
        validateCallsInputBinding(raw as CallsInputBinding, 'ctx'),
        null,
      );
    }
  });

  it('rejects empty, leading/trailing/consecutive dots, whitespace-only, and banned prototype segments', () => {
    const invalidPaths = [
      '',
      '.',
      '..',
      '.payload',
      'payload.',
      'payload..target',
      ' ',
      'payload. .target',
      '__proto__',
      'payload.__proto__',
      '__proto__.target',
      'payload.__proto__.target',
      'prototype',
      'payload.prototype.x',
      'constructor',
      'payload.constructor.prototype',
    ];
    for (const path of invalidPaths) {
      const parsed = parseProjectionPath(path);
      assert.equal(parsed.ok, false, `expected path '${path}' to be rejected`);
      assert.throws(
        () => parseCallsInputBinding({ from: 'prep', path }, 'ctx'),
        /ctx:/,
      );
    }
    const ok = parseProjectionPath('payload.nested.target');
    assert.deepEqual(ok, { ok: true, segments: ['payload', 'nested', 'target'] });
  });

  it('isPlainObject accepts literal and null-prototype objects and rejects built-ins/classes/arrays', () => {
    class Custom {
      a = 1;
    }
    assert.equal(isPlainObject({}), true);
    assert.equal(isPlainObject(Object.create(null)), true);
    assert.equal(isPlainObject(null), false);
    assert.equal(isPlainObject(undefined), false);
    assert.equal(isPlainObject('str'), false);
    assert.equal(isPlainObject(123), false);
    assert.equal(isPlainObject([]), false);
    assert.equal(isPlainObject(new Date()), false);
    assert.equal(isPlainObject(new Map()), false);
    assert.equal(isPlainObject(new Set()), false);
    assert.equal(isPlainObject(/re/), false);
    assert.equal(isPlainObject(new Custom()), false);
  });

  it('resolves bare string and multi-segment plain-object projections including null-prototype objects', () => {
    const bare = resolveCallsInputValue('prep', { a: 1 });
    assert.deepEqual(bare, { ok: true, value: { a: 1 } });

    const nested = resolveCallsInputValue(
      { from: 'prep', path: 'payload.target' },
      { payload: { target: { rootPath: '/tmp/work' }, extra: 1 } },
    );
    assert.deepEqual(nested, { ok: true, value: { rootPath: '/tmp/work' } });

    const nullProtoLeaf = Object.create(null) as Record<string, unknown>;
    nullProtoLeaf.rootPath = '/tmp/null-proto';
    const nullProtoParent = Object.create(null) as Record<string, unknown>;
    nullProtoParent.payload = Object.create(null) as Record<string, unknown>;
    (nullProtoParent.payload as Record<string, unknown>).target = nullProtoLeaf;
    const fromNullProto = resolveCallsInputValue(
      { from: 'prep', path: 'payload.target' },
      nullProtoParent,
    );
    assert.equal(fromNullProto.ok, true);
    if (fromNullProto.ok) {
      assert.equal(fromNullProto.value.rootPath, '/tmp/null-proto');
    }
  });

  it('refuses inherited prototype properties and non-enumerable own properties fail-closed', () => {
    const inheritedOnPlain = resolveCallsInputValue(
      { from: 'prep', path: 'payload.toString' },
      { payload: {} },
    );
    assert.equal(inheritedOnPlain.ok, false);
    if (!inheritedOnPlain.ok) assert.equal(inheritedOnPlain.code, 'missing-key');

    const proto = { target: { rootPath: '/inherited' } };
    const inheritedHolder = Object.create(proto) as Record<string, unknown>;
    const customProtoIntermediate = resolveCallsInputValue(
      { from: 'prep', path: 'payload.target' },
      { payload: inheritedHolder },
    );
    assert.equal(customProtoIntermediate.ok, false);
    if (!customProtoIntermediate.ok) assert.equal(customProtoIntermediate.code, 'non-object');

    const customProtoLeaf = resolveCallsInputValue(
      { from: 'prep', path: 'payload' },
      { payload: inheritedHolder },
    );
    assert.equal(customProtoLeaf.ok, false);
    if (!customProtoLeaf.ok) assert.equal(customProtoLeaf.code, 'non-object-leaf');

    const nonEnumHolder: Record<string, unknown> = {};
    Object.defineProperty(nonEnumHolder, 'target', {
      value: { rootPath: '/hidden' },
      enumerable: false,
      configurable: true,
    });
    const nonEnumRes = resolveCallsInputValue(
      { from: 'prep', path: 'payload.target' },
      { payload: nonEnumHolder },
    );
    assert.equal(nonEnumRes.ok, false);
    if (!nonEnumRes.ok) assert.equal(nonEnumRes.code, 'missing-key');
  });

  it('refuses non-plain-object roots, intermediates, leaves, missing keys, and invalid paths', () => {
    assert.equal(resolveCallsInputValue('prep', null).ok, false);
    assert.equal(resolveCallsInputValue('prep', []).ok, false);
    assert.equal(resolveCallsInputValue('prep', new Date()).ok, false);

    const badPath = resolveCallsInputValue(
      { from: 'prep', path: 'payload.__proto__' },
      { payload: {} },
    );
    assert.equal(badPath.ok, false);
    if (!badPath.ok) assert.equal(badPath.code, 'invalid-path');

    const nonObjRoot = resolveCallsInputValue(
      { from: 'prep', path: 'payload.target' },
      'not-an-object',
    );
    assert.equal(nonObjRoot.ok, false);
    if (!nonObjRoot.ok) assert.equal(nonObjRoot.code, 'non-object');

    const missing = resolveCallsInputValue(
      { from: 'prep', path: 'payload.target' },
      { payload: {} },
    );
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.code, 'missing-key');

    for (const badIntermediate of [null, 42, 'str', [], new Date(), new Map()]) {
      const res = resolveCallsInputValue(
        { from: 'prep', path: 'payload.target' },
        { payload: badIntermediate },
      );
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.code, 'non-object');
    }

    class CustomLeaf {
      rootPath = '/x';
    }
    for (const badLeaf of [null, undefined, 42, 'str', true, [], new Date(), new Map(), /x/, new CustomLeaf()]) {
      const res = resolveCallsInputValue(
        { from: 'prep', path: 'payload.target' },
        { payload: { target: badLeaf } },
      );
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.code, 'non-object-leaf');
    }
  });

  it('deduplicates parent stems in callsGateStems while preserving order', () => {
    const stems = callsGateStems({
      target: { from: 'prep', path: 'payload.target' },
      config: { from: 'prep', path: 'payload.trainConfig' },
      meta: 'meta',
      extra: { from: 'meta', path: 'sub' },
    });
    assert.deepEqual(stems, ['prep', 'meta']);
    assert.deepEqual(callsGateStems(undefined), []);
    assert.deepEqual(callsGateStems({}), []);
  });

  it('detects whether a workflow def uses any calls input projection', () => {
    const bareDef = {
      steps: [{ callsInputs: { a: 'a', b: 'b' } }],
    } as unknown as Pick<WorkflowDef, 'steps'>;
    assert.equal(defUsesCallsInputProjection(bareDef), false);

    const projDef = {
      steps: [
        { callsInputs: { a: 'a' } },
        { callsInputs: { target: { from: 'prep', path: 'payload.target' } } },
      ],
    } as unknown as Pick<WorkflowDef, 'steps'>;
    assert.equal(defUsesCallsInputProjection(projDef), true);
  });
});
