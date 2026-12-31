import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { parseProduce, parseWorkdirFrom } from '../src/paths.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDef, cancelCleanupSteps, DefError, expandIncludes, finalizeDefs, hashDef, InterfaceCallDefinitionError, lintDef, loadDefFile, loadDefs, loadDefsRaw, loadDefsUnfinalized, parseDef, reportCallsCycles, validateCallsEdges, validateDef } from '../src/defs.ts';
import type { DefLoadFailure } from '../src/defs.ts';
import { def, input, step } from './helpers.ts';

const delivery = {
  name: 'delivery',
  title: 'Software delivery',
  inputs: [{ name: 'proposal' }],
  steps: [
    { name: 'planner', consumes: ['proposal'], produces: ['plan'], body: 'plan it' },
    { name: 'builder', consumes: ['plan'], produces: ['pr'] },
    { name: 'reviewer', consumes: ['pr'], produces: ['verdict'] },
    { name: 'merger', consumes: ['verdict'], produces: ['merge'], terminal: true },
  ],
};

test('invocation selection strictly preserves the parent-authored contract and JSON policy', () => {
  const claim = {
    name: 'report', version: '1', selection: 'invocation',
    signature: { inputs: [{ name: 'data' }], outputs: [{ name: 'result' }] },
    policy: { name: 'local', version: '1', config: { weights: [1, true, null] } },
  };
  const parse = (callsInterface: unknown) => parseDef({ name: 'parent', inputs: [{ name: 'seed' }],
    steps: [{ name: 'choose', callsInterface, inputs: { data: 'seed' }, produces: ['result'] }] });
  assert.deepEqual(parse(claim).steps[0]!.callsInterface, claim);
  for (const bad of [
    { ...claim, selection: 'other' }, { ...claim, signature: undefined },
    { ...claim, policy: { ...claim.policy, config: { bad: undefined } } },
    { ...claim, policy: { ...claim.policy, extra: true } },
    { ...claim, signature: { inputs: [{ name: 'x' }, { name: 'x' }], outputs: [] } },
    { ...claim, policy: { ...claim.policy, config: new Date() } },
  ]) assert.throws(() => parse(bad), InterfaceCallDefinitionError);
});

test('parseDef builds a valid def and fills defaults', () => {
  const def = parseDef(delivery);
  assert.equal(def.name, 'delivery');
  assert.equal(def.title, 'Software delivery');
  assert.equal(def.inputs[0]!.producer, 'human');
  assert.equal(def.inputs[0]!.seedOwed, false);
  const planner = def.steps[0]!;
  assert.equal(planner.cadence, '0s');
  assert.equal(planner.cadenceSecs, 0);
  assert.equal(planner.parallel, 1);
  assert.equal(planner.maxAttempts, 3);
  assert.equal(planner.workdir, undefined); // no default: absent unless the def sets it
  assert.deepEqual(planner.invalidates, ['proposal']); // defaults to consumed stems
  assert.equal(def.steps[3]!.terminal, true);
});

test('include expansion preserves live CAS resolution roles without hashing or serializing them', () => {
  const parent = buildDef({ name: 'parent', inputs: [{ name: 'seed' }],
    steps: [{ include: 'child', as: 'nested', inputs: { seed: 'seed' } }] });
  const child = buildDef({ name: 'child', inputs: [{ name: 'seed' }],
    steps: [{ name: 'work', consumes: ['seed'], produces: ['done'] }] });
  const resolve = (name: string) => name === 'child' ? child : undefined;
  const baseline = expandIncludes(parent, resolve);
  const context = Object.freeze({ projectRoot: '/project/workflows', globalRoot: '/global/workflows' });
  Object.defineProperty(parent, 'bundleResolutionContext', { value: context, enumerable: false });
  Object.defineProperty(parent, 'bundleStoreRoots', { value: [context.projectRoot], enumerable: false });
  const expanded = expandIncludes(parent, resolve);
  assert.equal(expanded.bundleResolutionContext, context);
  assert.deepEqual(expanded.bundleStoreRoots, [context.projectRoot]);
  assert.deepEqual(Object.getOwnPropertyDescriptor(expanded, 'bundleResolutionContext'),
    Object.getOwnPropertyDescriptor(parent, 'bundleResolutionContext'));
  assert.equal(hashDef(expanded), hashDef(baseline));
  assert.equal(JSON.stringify(expanded), JSON.stringify(baseline));
  assert.equal(JSON.parse(JSON.stringify(expanded)).bundleResolutionContext, undefined);
});

test('parseDef accepts workdirFrom and records its grammar field', () => {
  const parsed = parseDef({
    name: 'workdir',
    inputs: [{ name: 'workspace' }],
    steps: [{ name: 'builder', consumes: ['workspace'], produces: ['pr'], workdirFrom: 'workspace.payload.worktreePath' }],
  });
  assert.equal(parsed.steps[0]!.workdirFrom, 'workspace.payload.worktreePath');
});

test('workdir and workdirFrom are mutually exclusive', () => {
  assert.throws(
    () => parseDef({
      name: 'workdir-both',
      inputs: [{ name: 'workspace' }],
      steps: [{
        name: 'builder',
        consumes: ['workspace'],
        produces: ['pr'],
        workdir: '.',
        workdirFrom: 'workspace.payload.worktreePath',
      }],
    }),
    (e: unknown) => e instanceof DefError && /workdir and workdirFrom are mutually exclusive/.test(e.message),
  );
});

test('workdirFrom requires a declared stem and a dotted value path', () => {
  assert.throws(
    () => parseDef({
      name: 'workdir-missing-stem',
      inputs: [{ name: 'workspace' }],
      steps: [{ name: 'builder', consumes: ['workspace'], produces: ['pr'], workdirFrom: 'other.payload.path' }],
    }),
    (e: unknown) =>
      e instanceof DefError &&
      /workdirFrom stem 'other' is neither in consumes nor a declared input/.test(e.message),
  );
  assert.throws(
    () => parseDef({
      name: 'workdir-bare-stem',
      inputs: [{ name: 'workspace' }],
      steps: [{ name: 'builder', consumes: ['workspace'], produces: ['pr'], workdirFrom: 'workspace' }],
    }),
    (e: unknown) => e instanceof DefError && /non-empty value path/.test(e.message),
  );
  assert.throws(
    () => parseDef({
      name: 'workdir-bare-dotted-stem',
      inputs: [{ name: 'a.b' }],
      steps: [{ name: 'builder', consumes: ['a.b'], produces: ['pr'], workdirFrom: 'a.b' }],
    }),
    (e: unknown) => e instanceof DefError && /non-empty value path/.test(e.message),
  );
});

test('workdirFrom rejects map and reduce consume stems', () => {
  assert.throws(
    () => parseDef({
      name: 'workdir-map',
      inputs: [{ name: 'seed' }],
      steps: [
        { name: 'gather', consumes: ['seed'], produces: ['items[]'] },
        { name: 'check', consumes: ['items[$i]'], produces: ['items[$i].checked'], workdirFrom: 'items.payload.path' },
      ],
    }),
    (e: unknown) => e instanceof DefError && /uses a map consume/.test(e.message),
  );
  assert.throws(
    () => parseDef({
      name: 'workdir-reduce',
      inputs: [{ name: 'seed' }],
      steps: [
        { name: 'gather', consumes: ['seed'], produces: ['items[]'] },
        { name: 'check', consumes: ['items[*]'], produces: ['summary'], workdirFrom: 'items.payload.path' },
      ],
    }),
    (e: unknown) => e instanceof DefError && /uses a reduce consume/.test(e.message),
  );
});

test('workdirFrom uses the longest consumed-stem prefix for dotted artifact paths', () => {
  const parsed = parseDef({
    name: 'workdir-longest',
    inputs: [{ name: 'a' }, { name: 'a.b' }],
    steps: [{ name: 'builder', consumes: ['a', 'a.b'], produces: ['pr'], workdirFrom: 'a.b.c' }],
  });
  const stepDef = parsed.steps[0]!;
  assert.deepEqual(parseWorkdirFrom(stepDef.workdirFrom!, stepDef.consumes), {
    raw: 'a.b.c',
    stem: 'a.b',
    path: 'c',
    mode: 'plain',
    source: 'consume',
  });
});

test('workdirFrom accepts a declared input the step does not consume', () => {
  // The reason this form exists: a COMMAND step cannot consume a human-supplied
  // seed at all (the consumed-artifact gate refuses a value with no producer
  // signature), so naming the input here is the only way a run-supplied project
  // root can reach a step that has no consumes.
  const parsed = parseDef({
    name: 'workdir-input',
    inputs: [{ name: 'target' }],
    steps: [{ name: 'provisioner', consumes: [], produces: ['workspace'], workdirFrom: 'target.path' }],
  });
  const stepDef = parsed.steps[0]!;
  assert.deepEqual(parseWorkdirFrom(stepDef.workdirFrom!, stepDef.consumes, ['target']), {
    raw: 'target.path',
    stem: 'target',
    path: 'path',
    mode: 'plain',
    source: 'input',
  });
});

test('workdirFrom prefers a consume over a same-named input', () => {
  // Precedence matters: an existing def whose step consumes the input it takes
  // its workdir from must keep reading out of the firing's consume map, not out
  // of the instance artifact table, or its per-firing binding would be lost.
  const parsed = parseDef({
    name: 'workdir-precedence',
    inputs: [{ name: 'workspace' }],
    steps: [{ name: 'builder', consumes: ['workspace'], produces: ['pr'], workdirFrom: 'workspace.path' }],
  });
  const stepDef = parsed.steps[0]!;
  assert.deepEqual(parseWorkdirFrom(stepDef.workdirFrom!, stepDef.consumes, ['workspace']), {
    raw: 'workspace.path',
    stem: 'workspace',
    path: 'path',
    mode: 'plain',
    source: 'consume',
  });
});

test('workdirFrom rejects a bare declared-input stem with no value path', () => {
  assert.throws(
    () => parseDef({
      name: 'workdir-bare-input',
      inputs: [{ name: 'target' }],
      steps: [{ name: 'provisioner', consumes: [], produces: ['workspace'], workdirFrom: 'target' }],
    }),
    (e: unknown) => e instanceof DefError && /non-empty value path/.test(e.message),
  );
  assert.throws(
    () => parseDef({
      name: 'workdir-bare-dotted-input',
      inputs: [{ name: 'a.b' }],
      steps: [{ name: 'provisioner', consumes: [], produces: ['workspace'], workdirFrom: 'a.b' }],
    }),
    (e: unknown) => e instanceof DefError && /non-empty value path/.test(e.message),
  );
});

test('parseDef parses cadence durations to seconds', () => {
  const def = parseDef({
    name: 'poll',
    inputs: [{ name: 'seed' }],
    steps: [{ name: 'watch', consumes: ['seed'], produces: ['report'], cadence: '30m' }],
  });
  assert.equal(def.steps[0]!.cadenceSecs, 1800);
});

test('parseDef classifies map and reduce wiring', () => {
  const def = parseDef({
    name: 'research',
    inputs: [{ name: 'question' }],
    steps: [
      { name: 'gather', consumes: ['question'], produces: ['gather.source[]'] },
      { name: 'fmt', consumes: ['gather.source[$i]'], produces: ['gather.source[$i].formatcheck'] },
      { name: 'synth', consumes: ['gather.source[*]'], produces: ['draft'] },
    ],
  });
  assert.equal(def.steps[1]!.consumes[0]!.mode, 'map');
  assert.equal(def.steps[2]!.consumes[0]!.mode, 'reduce');
});

test('rejects a non-object definition', () => {
  assert.throws(() => parseDef('nope'), DefError);
  assert.throws(() => parseDef(null), DefError);
});

test('rejects a missing/blank name', () => {
  assert.throws(() => parseDef({ steps: [{ name: 'a' }] }), DefError);
  assert.throws(() => parseDef({ name: 'has space', steps: [{ name: 'a' }] }), /alphanumeric/);
});

test('rejects a workflow with no steps', () => {
  assert.throws(() => parseDef({ name: 'empty', inputs: [{ name: 'x' }] }), /at least one step/);
});

test('validateDef flags a dangling consume', () => {
  const errors = validateDef(buildDef({
    name: 'bad',
    inputs: [{ name: 'a' }],
    steps: [{ name: 'one', consumes: ['a'], produces: ['b'] }, { name: 'two', consumes: ['nope'], produces: ['c'] }],
  }));
  assert.ok(errors.some((e) => e.includes("nothing produces 'nope'")), errors.join('; '));
});

test('validateDef flags two producers for one artifact', () => {
  const errors = validateDef(buildDef({
    name: 'bad',
    inputs: [{ name: 'a' }],
    steps: [
      { name: 'one', consumes: ['a'], produces: ['x'] },
      { name: 'two', consumes: ['a'], produces: ['x'] },
    ],
  }));
  assert.ok(errors.some((e) => e.includes('two producers')), errors.join('; '));
});

test('validateDef flags an input that collides with a step name', () => {
  const errors = validateDef(buildDef({
    name: 'bad',
    inputs: [{ name: 'planner' }],
    steps: [{ name: 'planner', consumes: ['planner'], produces: ['plan'] }],
  }));
  assert.ok(errors.some((e) => e.includes('both an input and a step')), errors.join('; '));
});

test('validateDef flags a map consume without a per-element produce', () => {
  const errors = validateDef(buildDef({
    name: 'bad',
    inputs: [{ name: 'q' }],
    steps: [
      { name: 'gather', consumes: ['q'], produces: ['set[]'] },
      { name: 'broken', consumes: ['set[$i]'], produces: ['summary'] }, // singleton, not map
    ],
  }));
  assert.ok(errors.some((e) => e.includes('produces no per-element')), errors.join('; '));
});

test('validateDef flags a reduce over a non-collection', () => {
  const errors = validateDef(buildDef({
    name: 'bad',
    inputs: [{ name: 'q' }],
    steps: [{ name: 'synth', consumes: ['q', 'ghost[*]'], produces: ['draft'] }],
  }));
  assert.ok(errors.some((e) => e.includes("no step produces 'ghost[]'")), errors.join('; '));
});

test('validateDef detects a dependency cycle', () => {
  const errors = validateDef(buildDef({
    name: 'stepy',
    inputs: [],
    steps: [
      { name: 'a', consumes: ['y'], produces: ['x'] },
      { name: 'b', consumes: ['x'], produces: ['y'] },
    ],
  }));
  assert.ok(errors.some((e) => e.includes('dependency cycle')), errors.join('; '));
});

test('the knock-back graph is NOT a cycle (reject is runtime, not a dep edge)', () => {
  // reviewer consumes pr and produces verdict; builder consumes plan produces pr.
  // The reject feedback is a runtime action, not a consume edge, so this is a DAG.
  const errors = validateDef(parseDef(delivery));
  assert.deepEqual(errors, []);
});

test('buildDef rejects consumes that are not a list of strings', () => {
  assert.throws(
    () => buildDef({ name: 'bad', inputs: [{ name: 'a' }], steps: [{ name: 'x', consumes: 'a', produces: ['y'] }] }),
    /must be a list of strings/,
  );
});

test('buildDef rejects a produce entry that is neither a string nor a { name, schema }', () => {
  assert.throws(
    () => buildDef({ name: 'bad', inputs: [{ name: 'a' }], steps: [{ name: 'x', consumes: ['a'], produces: [42] }] }),
    /must be a string or a \{ name, schema, judges, maxAttempts, maxSchemaFailures, bind \} mapping/,
  );
});

test('buildDef rejects a bare indexed map output before it can be claimed', () => {
  assert.throws(
    () => buildDef({
      name: 'bare-map-output',
      inputs: [{ name: 'seed' }],
      steps: [
        { name: 'gather', consumes: ['seed'], produces: ['source[]'] },
        { name: 'index', consumes: ['source[$i]'], produces: [{ name: 'rows[$i]', schema: { type: 'object' } }] },
      ],
    }),
    /map produce requires a named child suffix.*collection members/,
  );
});

// ---- §24 judges: validation (parseJudges / parseProduces) --------------------

test('buildDef rejects a judges: entry missing a name', () => {
  assert.throws(
    () =>
      buildDef({
        name: 'bad',
        inputs: [{ name: 'a' }],
        steps: [
          {
            name: 'researcher',
            consumes: ['a'],
            produces: [{ name: 'report', judges: [{ body: 'evaluate completeness' }] }],
          },
        ],
      }),
    (e: unknown) => e instanceof DefError && /produce 'report'\.judges\[0\]\.name must be a string/.test((e as Error).message),
  );
});

test('buildDef rejects a judges: entry with both body and bodyFile set', () => {
  assert.throws(
    () =>
      buildDef({
        name: 'bad',
        inputs: [{ name: 'a' }],
        steps: [
          {
            name: 'researcher',
            consumes: ['a'],
            produces: [
              {
                name: 'report',
                judges: [{ name: 'completeness', body: 'inline', bodyFile: 'x.md' }],
              },
            ],
          },
        ],
      }),
    (e: unknown) => e instanceof DefError && /judge 'completeness': set either body or bodyFile, not both/.test((e as Error).message),
  );
});

test('buildDef rejects a judges: entry with neither body nor bodyFile set', () => {
  assert.throws(
    () =>
      buildDef({
        name: 'bad',
        inputs: [{ name: 'a' }],
        steps: [
          {
            name: 'researcher',
            consumes: ['a'],
            produces: [{ name: 'report', judges: [{ name: 'completeness' }] }],
          },
        ],
      }),
    (e: unknown) => e instanceof DefError && /judge 'completeness': must set either body or bodyFile/.test((e as Error).message),
  );
});

test('buildDef rejects duplicate judge names on the same produce', () => {
  assert.throws(
    () =>
      buildDef({
        name: 'bad',
        inputs: [{ name: 'a' }],
        steps: [
          {
            name: 'researcher',
            consumes: ['a'],
            produces: [
              {
                name: 'report',
                judges: [
                  { name: 'completeness', body: 'evaluate completeness' },
                  { name: 'completeness', body: 'evaluate again' },
                ],
              },
            ],
          },
        ],
      }),
    (e: unknown) => e instanceof DefError && /produce 'report'\.judges: duplicate judge name 'completeness'/.test((e as Error).message),
  );
});

test('buildDef rejects judges: declared on a non-singleton (collection) produce', () => {
  assert.throws(
    () =>
      buildDef({
        name: 'bad',
        inputs: [{ name: 'a' }],
        steps: [
          {
            name: 'gatherer',
            consumes: ['a'],
            produces: [
              {
                name: 'items[]',
                judges: [{ name: 'completeness', body: 'evaluate completeness' }],
              },
            ],
          },
        ],
      }),
    (e: unknown) =>
      e instanceof DefError &&
      /produce 'items\[\]': judges: is only supported on singleton produces \(v1\), got a collection produce/.test((e as Error).message),
  );
});

test('buildDef parses native judge modifier scopes and keeps their grammar fail-closed', () => {
  const scoped = buildDef({
    name: 'scoped-judge',
    modifiers: ['express', 'deep'],
    inputs: [{ name: 'seed' }],
    steps: [{
      name: 'writer',
      consumes: ['seed'],
      produces: [{ name: 'draft', judges: [{ name: 'evidence', body: 'check', modifiers: ['deep'] }] }],
    }],
  });
  assert.deepEqual(scoped.steps[0]!.produces[0]!.judges?.[0]?.modifiers, ['deep']);
  assert.deepEqual(scoped.steps.find((step) => step.judges)?.judgeModifiers, ['deep']);
  const standardScoped = parseDef({
    name: 'scoped-judge',
    modifiers: ['express', 'deep'],
    inputs: [{ name: 'seed' }],
    steps: [{
      name: 'writer',
      consumes: ['seed'],
      produces: [{ name: 'draft', judges: [{ name: 'evidence', body: 'check', modifiers: ['express'] }] }],
    }],
  });
  assert.notEqual(hashDef(scoped), hashDef(standardScoped));

  const base = {
    name: 'bad-scoped-judge',
    modifiers: ['deep'],
    inputs: [{ name: 'seed' }],
    steps: [{
      name: 'writer',
      consumes: ['seed'],
      produces: [{ name: 'draft', judges: [{ name: 'evidence', body: 'check', modifiers: ['deep'] }] }],
    }],
  };
  assert.throws(
    () => parseDef({ ...base, modifiers: undefined }),
    (e: unknown) => e instanceof DefError && /scopes modifiers but workflow 'bad-scoped-judge' declares no modifiers/.test(e.message),
  );
  assert.throws(
    () => parseDef({ ...base, modifiers: ['express'] }),
    (e: unknown) => e instanceof DefError && /modifier 'deep' is not in workflow/.test(e.message),
  );
  for (const values of [[], ['deep', 'deep'], ['deep review'], ['deep:review']]) {
    assert.throws(
      () => parseDef({
	...base,
	steps: [{
	  ...base.steps[0]!,
	  produces: [{ name: 'draft', judges: [{ name: 'evidence', body: 'check', modifiers: values }] }],
	}],
      }),
      DefError,
    );
  }
  assert.throws(
    () => parseDef({
      ...base,
      steps: [{
	...base.steps[0]!,
	produces: [{ name: 'draft', judges: [{ name: 'evidence', body: 'check', modifiers: ['deep'], unexpected: true }] }],
      }],
    }),
    (e: unknown) => e instanceof DefError && /unknown key 'unexpected'/.test(e.message),
  );
});

test('validateDef requires scoped judged producers to be strictly downstream of a modifier bind', () => {
  const binder = {
    name: 'choose',
    consumes: ['seed'],
    produces: [{ name: 'selection', bind: 'modifier' }],
  };
  const scoped = {
    name: 'writer',
    consumes: ['seed'],
    produces: [{ name: 'draft', judges: [{ name: 'evidence', body: 'check', modifiers: ['deep'] }] }],
  };
  assert.throws(
    () => parseDef({ name: 'parallel', modifiers: ['deep'], inputs: [{ name: 'seed' }], steps: [binder, scoped] }),
    (e: unknown) => e instanceof DefError && /not strictly downstream of artifact 'selection'/.test(e.message),
  );
  const downstream = parseDef({
    name: 'downstream',
    modifiers: ['deep'],
    inputs: [{ name: 'seed' }],
    steps: [binder, { ...scoped, consumes: ['selection'] }],
  });
  assert.deepEqual(validateDef(downstream), []);

  assert.throws(
    () => parseDef({
      name: 'upstream',
      modifiers: ['deep'],
      inputs: [{ name: 'seed' }],
      steps: [scoped, { ...binder, consumes: ['draft'] }],
    }),
    (e: unknown) => e instanceof DefError && /not strictly downstream of artifact 'selection'/.test(e.message),
    'a binder that depends on the judged output is downstream, not a safe prerequisite',
  );
  assert.throws(
    () => parseDef({
      name: 'same-step',
      modifiers: ['deep'],
      inputs: [{ name: 'seed' }],
      steps: [{
	name: 'choose-and-write',
	consumes: ['seed'],
	produces: [
	  { name: 'selection', bind: 'modifier' },
	  { name: 'draft', judges: [{ name: 'evidence', body: 'check', modifiers: ['deep'] }] },
	],
      }],
    }),
    (e: unknown) => e instanceof DefError && /not strictly downstream of artifact 'selection'/.test(e.message),
    'the binder step itself is not strictly downstream of its own bound artifact',
  );

  const mapSteps = (consumer: string) => [
    { name: 'gather', consumes: ['seed'], produces: ['items[]'] },
    {
      name: 'assess',
      consumes: ['items[$i]'],
      produces: [
	{ name: 'items[$i].selection', bind: 'modifier' },
	{ name: 'items[$i].analysis' },
      ],
    },
    {
      name: 'writer',
      consumes: [consumer],
      produces: [{ name: 'draft', judges: [{ name: 'evidence', body: 'check', modifiers: ['deep'] }] }],
    },
  ];
  const exactMapSuffix = parseDef({
    name: 'exact-map-suffix',
    modifiers: ['deep'],
    inputs: [{ name: 'seed' }],
    steps: mapSteps('items[*].selection'),
  });
  assert.deepEqual(validateDef(exactMapSuffix), [], 'the exact bound map suffix is downstream');
  for (const [name, consumer] of [['sibling-map-lane', 'items[*].analysis'], ['bare-map-lane', 'items[*]']] as const) {
    assert.throws(
      () => parseDef({ name, modifiers: ['deep'], inputs: [{ name: 'seed' }], steps: mapSteps(consumer) }),
      (e: unknown) => e instanceof DefError && /not strictly downstream of artifact 'items\[\$i\]\.selection'/.test(e.message),
      `${name} must not be mistaken for the bound map suffix`,
    );
  }

  const startBound = parseDef({
    name: 'start-bound',
    modifiers: ['deep'],
    inputs: [{ name: 'seed' }],
    steps: [scoped],
  });
  assert.deepEqual(validateDef(startBound), []);
});

// ---- executor:/command:/spec: declarative executor dispatch ------------------

test('parseDef rejects executor: command with no command:', () => {
  assert.throws(
    () =>
      parseDef({
        name: 'bad',
        inputs: [{ name: 'a' }],
        steps: [
          { name: 'runner', consumes: ['a'], produces: ['result'], executor: 'command' },
        ],
      }),
    (e: unknown) => e instanceof DefError && /has executor 'command' but no command:/.test((e as Error).message),
  );
});

test('parseDef rejects executor: agent (explicit) with no body:', () => {
  assert.throws(
    () =>
      parseDef({
        name: 'bad',
        inputs: [{ name: 'a' }],
        steps: [
          { name: 'runner', consumes: ['a'], produces: ['result'], executor: 'agent' },
        ],
      }),
    (e: unknown) => e instanceof DefError && /has executor 'agent' but no body:/.test((e as Error).message),
  );
});

test('parseDef accepts executor: agent (or omitted) with a real body', () => {
  const wf = parseDef({
    name: 'ok',
    inputs: [{ name: 'a' }],
    steps: [
      { name: 'omitted', consumes: ['a'], produces: ['plan'], body: 'do the thing' },
      { name: 'explicit', consumes: ['plan'], produces: ['result'], executor: 'agent', body: 'do the other thing' },
    ],
  });
  assert.equal(wf.steps.find((s) => s.name === 'omitted')!.executor, undefined);
  assert.equal(wf.steps.find((s) => s.name === 'explicit')!.executor, 'agent');
});

test('parseDef rejects a step declaring an executor not in the def-level executors: allow-list', () => {
  assert.throws(
    () =>
      parseDef({
        name: 'bad',
        executors: ['agent', 'command'],
        inputs: [{ name: 'a' }],
        steps: [
          { name: 'runner', consumes: ['a'], produces: ['result'], executor: 'weird', command: 'echo hi' },
        ],
      }),
    (e: unknown) => e instanceof DefError && /does not list it/.test((e as Error).message),
  );
});

test('parseDef accepts an opaque executor value with no executors: allow-list and no command/body requirement', () => {
  const wf = parseDef({
    name: 'ok',
    inputs: [{ name: 'a' }],
    steps: [
      { name: 'runner', consumes: ['a'], produces: ['result'], executor: 'browser-automation' },
    ],
  });
  assert.equal(wf.steps.find((s) => s.name === 'runner')!.executor, 'browser-automation');
});

test('parseDef rejects a judge entry declaring executor: command with no command: (same validateDef rule, synthesized step)', () => {
  assert.throws(
    () =>
      parseDef({
        name: 'bad',
        inputs: [{ name: 'a' }],
        steps: [
          {
            name: 'researcher',
            consumes: ['a'],
            produces: [
              {
                name: 'report',
                judges: [{ name: 'ci-gate', body: 'unused', executor: 'command' }],
              },
            ],
          },
        ],
      }),
    (e: unknown) =>
      e instanceof DefError &&
      /step 'researcher\.report\.judges\.ci-gate' has executor 'command' but no command:/.test((e as Error).message),
  );
});

test('parseDef aggregates validation errors into a single thrown DefError', () => {
  assert.throws(
    () =>
      parseDef({
        name: 'bad',
        inputs: [{ name: 'a' }],
        steps: [
          { name: 'one', consumes: ['a'], produces: ['b'] },
          { name: 'two', consumes: ['nope'], produces: ['c'] },
        ],
      }),
    /invalid workflow 'bad'[\s\S]*nothing produces 'nope'/,
  );
});

test('validateDef flags more than one map consume in a step', () => {
  const errors = validateDef(buildDef({
    name: 'bad',
    inputs: [{ name: 'q' }],
    steps: [
      { name: 'g1', consumes: ['q'], produces: ['a[]'] },
      { name: 'g2', consumes: ['q'], produces: ['b[]'] },
      { name: 'multi', consumes: ['a[$i]', 'b[$i]'], produces: ['a[$i].x'] },
    ],
  }));
  assert.ok(errors.some((e) => e.includes('more than one map consume')), errors.join('; '));
});

test('validateDef flags more than one reduce consume in a step', () => {
  const errors = validateDef(buildDef({
    name: 'bad',
    inputs: [{ name: 'q' }],
    steps: [
      { name: 'g1', consumes: ['q'], produces: ['a[]'] },
      { name: 'g2', consumes: ['q'], produces: ['b[]'] },
      { name: 'multi', consumes: ['a[*]', 'b[*]'], produces: ['draft'] },
    ],
  }));
  assert.ok(errors.some((e) => e.includes('more than one reduce consume')), errors.join('; '));
});

test('validateDef flags a step that mixes a map and a reduce consume', () => {
  const errors = validateDef(buildDef({
    name: 'bad',
    inputs: [{ name: 'q' }],
    steps: [
      { name: 'g', consumes: ['q'], produces: ['a[]'] },
      { name: 'mix', consumes: ['a[$i]', 'a[*]'], produces: ['a[$i].x'] },
    ],
  }));
  assert.ok(errors.some((e) => e.includes('mixes a map and a reduce')), errors.join('; '));
});

test('validateDef flags two differently-suffixed reduces on the same stem as more than one reduce consume', () => {
  const errors = validateDef(buildDef({
    name: 'bad',
    inputs: [{ name: 'q' }],
    steps: [
      { name: 'g', consumes: ['q'], produces: ['a[]'] },
      { name: 'x', consumes: ['a[$i]'], produces: ['a[$i].a'] },
      { name: 'y', consumes: ['a[$i]'], produces: ['a[$i].b'] },
      { name: 'multi', consumes: ['a[*].a', 'a[*].b'], produces: ['draft'] },
    ],
  }));
  assert.ok(errors.some((e) => e.includes('more than one reduce consume')), errors.join('; '));
});

test('validateDef flags a per-element produce with no map consume to bind it', () => {
  const errors = validateDef(buildDef({
    name: 'bad',
    inputs: [{ name: 'q' }],
    steps: [
      { name: 'g', consumes: ['q'], produces: ['a[]'] },
      { name: 'weird', consumes: ['q'], produces: ['a[$i].x'] }, // map produce, no $i consume
    ],
  }));
  assert.ok(errors.some((e) => e.includes('no map ($i) consume to bind it')), errors.join('; '));
});

test('validateDef flags a reduce-mode step that produces only collections (silently dead)', () => {
  const errors = validateDef(buildDef({
    name: 'bad',
    inputs: [{ name: 'q' }],
    steps: [
      { name: 'gather', consumes: ['q'], produces: ['set[]'] },
      { name: 'synth', consumes: ['set[*]'], produces: ['out[]'] },
    ],
  }));
  assert.ok(
    errors.some((e) => e.includes('step synth is reduce-mode but produces only collections; reduce steps can only discharge singleton produces')),
    errors.join('; '),
  );
});

test('validateDef rejects a map step with a collection output that its keyed run cannot discharge', () => {
  const errors = validateDef(buildDef({
    name: 'map-collection',
    inputs: [{ name: 'q' }],
    outputs: ['derived'],
    steps: [
      { name: 'gather', consumes: ['q'], produces: ['src[]'] },
      { name: 'map', consumes: ['src[$i]'], produces: ['src[$i].checked', 'derived[]'] },
    ],
  }));
  assert.ok(errors.some((e) => e.includes("step 'map' is map-mode and cannot produce collection 'derived[]'")), errors.join('; '));
});

test('validateDef rejects a reduce step with a collection output even beside a singleton', () => {
  const errors = validateDef(buildDef({
    name: 'reduce-collection',
    inputs: [{ name: 'q' }],
    outputs: ['draft', 'derived'],
    steps: [
      { name: 'gather', consumes: ['q'], produces: ['src[]'] },
      { name: 'reduce', consumes: ['src[*]'], produces: ['draft', 'derived[]'] },
    ],
  }));
  assert.ok(errors.some((e) => e.includes("step 'reduce' is reduce-mode and cannot produce collection 'derived[]'")), errors.join('; '));
});

test('validateDef rejects a map step with a singleton output outside its keyed discharge set', () => {
  const errors = validateDef(buildDef({
    name: 'map-singleton',
    inputs: [{ name: 'q' }],
    outputs: ['summary'],
    steps: [
      { name: 'gather', consumes: ['q'], produces: ['src[]'] },
      { name: 'map', consumes: ['src[$i]'], produces: ['src[$i].checked', 'summary'] },
    ],
  }));
  assert.ok(errors.some((e) => e.includes("step 'map' is map-mode and cannot produce singleton 'summary'")), errors.join('; '));
});

test('validateDef accepts a plain step with two explicitly targetable collection outputs', () => {
  const errors = validateDef(buildDef({
    name: 'plain-two-collections',
    inputs: [{ name: 'q' }],
    outputs: ['a', 'b'],
    steps: [
      { name: 'gather', consumes: ['q'], produces: ['a[]', 'b[]'] },
    ],
  }));
  assert.deepEqual(errors, []);
});

test('duplicate collection stem with conflicting schemas is refused before instance creation', () => {
  const raw = {
    name: 'duplicate-collection-stem',
    inputs: [{ name: 'seed' }],
    outputs: ['items'],
    steps: [{
      name: 'gather', consumes: ['seed'], body: 'gather items',
      produces: [
        { name: 'items[]', schema: { type: 'object', required: ['left'] } },
        { name: 'items[]', schema: { type: 'object', required: ['right'] } },
      ],
    }],
  };
  const errors = validateDef(buildDef(raw));
  assert.ok(errors.some((error) => error.includes("step 'gather' declares collection 'items[]' more than once")),
    errors.join('; '));
  assert.throws(() => parseDef(raw), /declares collection 'items\[\]' more than once/);
});

test('validateDef keeps mixed singleton and collection outputs on a plain step valid', () => {
  const errors = validateDef(buildDef({
    name: 'plain-mixed',
    inputs: [{ name: 'q' }],
    outputs: ['draft', 'derived'],
    steps: [
      { name: 'gather', consumes: ['q'], produces: ['draft', 'derived[]'] },
    ],
  }));
  assert.deepEqual(errors, []);
});

test('validateDef does not flag a reduce-mode step that produces a singleton', () => {
  const errors = validateDef(buildDef({
    name: 'ok',
    inputs: [{ name: 'q' }],
    steps: [
      { name: 'gather', consumes: ['q'], produces: ['set[]'] },
      { name: 'synth', consumes: ['set[*]'], produces: ['summary'] },
    ],
  }));
  assert.ok(!errors.some((e) => e.includes('is reduce-mode but produces only collections')), errors.join('; '));
});

test('parseDef attaches a JSON Schema to a produce given as { name, schema }', () => {
  const def = parseDef({
    name: 'schemad',
    inputs: [{ name: 'q' }],
    steps: [
      {
        name: 'planner',
        consumes: ['q'],
        produces: [{ name: 'plan', schema: { type: 'object', required: ['plan'] } }],
      },
    ],
  });
  const plan = def.steps[0]!.produces[0]!;
  assert.equal(plan.stem, 'plan');
  assert.deepEqual(plan.schema, { type: 'object', required: ['plan'] });
});

test('parseDef leaves produces without a schema undefined and accepts mixed entries', () => {
  const def = parseDef({
    name: 'mixed',
    inputs: [{ name: 'q' }],
    steps: [
      {
        name: 'planner',
        consumes: ['q'],
        produces: ['plan', { name: 'notes', schema: { type: 'object' } }],
      },
    ],
  });
  assert.equal(def.steps[0]!.produces[0]!.schema, undefined);
  assert.deepEqual(def.steps[0]!.produces[1]!.schema, { type: 'object' });
});

test('parseDef attaches a JSON Schema to an input', () => {
  const def = parseDef({
    name: 'schemad-in',
    inputs: [{ name: 'proposal', schema: { type: 'object', required: ['text'] } }],
    steps: [{ name: 'a', consumes: ['proposal'], produces: ['plan'] }],
  });
  assert.deepEqual(def.inputs[0]!.schema, { type: 'object', required: ['text'] });
});

test('parseDef fills maxSchemaFailures default and parses an override', () => {
  const def = parseDef({
    name: 'caps',
    inputs: [{ name: 'q' }],
    steps: [
      { name: 'a', consumes: ['q'], produces: ['plan'] },
      { name: 'b', consumes: ['plan'], produces: ['pr'], maxSchemaFailures: 2 },
    ],
  });
  assert.equal(def.steps[0]!.maxSchemaFailures, 5);
  assert.equal(def.steps[1]!.maxSchemaFailures, 2);
});

test('buildDef rejects a malformed produce schema with a DefError', () => {
  assert.throws(
    () =>
      buildDef({
        name: 'bad',
        inputs: [{ name: 'q' }],
        steps: [{ name: 'a', consumes: ['q'], produces: [{ name: 'plan', schema: 42 }] }],
      }),
    (e: unknown) => e instanceof DefError && /must be a JSON Schema object or boolean/.test((e as Error).message),
  );
});

test('buildDef rejects a malformed input schema with a DefError', () => {
  assert.throws(
    () =>
      buildDef({
        name: 'bad',
        inputs: [{ name: 'q', schema: 'not-a-schema' }],
        steps: [{ name: 'a', consumes: ['q'], produces: ['plan'] }],
      }),
    DefError,
  );
});

test('buildDef rejects a produce schema with an unresolved $ref (gross error at load)', () => {
  assert.throws(
    () =>
      buildDef({
        name: 'bad',
        inputs: [{ name: 'q' }],
        steps: [{ name: 'a', consumes: ['q'], produces: [{ name: 'plan', schema: { $ref: '#/nope' } }] }],
      }),
    (e: unknown) => e instanceof DefError && /is not a valid JSON Schema/.test((e as Error).message),
  );
});

test('loadDefs discovers a workflow.yaml inside a subdirectory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-defs-sub-'));
  // a flat file...
  writeFileSync(
    join(dir, 'flat.yaml'),
    'name: flat\ninputs:\n  - name: x\nsteps:\n  - name: a\n    consumes: [x]\n    produces: [y]\n',
  );
  // ...and a packaged subdirectory with its own workflow.yaml
  const sub = join(dir, 'packaged');
  mkdirSync(sub);
  writeFileSync(
    join(sub, 'workflow.yaml'),
    'name: packaged\ninputs:\n  - name: seed\nsteps:\n  - name: run\n    consumes: [seed]\n    produces: [out]\n',
  );
  // a subdirectory WITHOUT a workflow.yaml is silently skipped, not an error
  mkdirSync(join(dir, 'empty-dir'));

  const all = loadDefs(dir);
  assert.deepEqual([...all.keys()].sort(), ['flat', 'packaged']);
});

test('loadDefFile and loadDefs read YAML from disk', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-defs-'));
  writeFileSync(
    join(dir, 'delivery.yaml'),
    [
      'name: delivery',
      'inputs:',
      '  - name: proposal',
      'steps:',
      '  - name: planner',
      '    consumes: [proposal]',
      '    produces: [plan]',
      '    body: |',
      '      Plan ${WORKFLOW}.',
      '  - name: builder',
      '    consumes: [plan]',
      '    produces: [pr]',
    ].join('\n'),
  );
  const single = loadDefFile(join(dir, 'delivery.yaml'));
  assert.equal(single.name, 'delivery');
  assert.equal(single.steps[0]!.body.trim(), 'Plan ${WORKFLOW}.');

  const all = loadDefs(dir);
  assert.deepEqual([...all.keys()], ['delivery']);
});

test('loadDefsUnfinalized: loadDefs(dir) deep-equals finalizeDefs(loadDefsUnfinalized(dir))', () => {
  // The extraction (defs.ts: loadDefs === finalizeDefs(loadDefsUnfinalized(dir)))
  // must be behavior-preserving. Build a dir with a top-level file AND a
  // subdir workflow.yaml, then assert the two paths produce identical maps.
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-defs-unfinal-'));
  writeFileSync(
    join(dir, 'delivery.yaml'),
    [
      'name: delivery',
      'inputs:',
      '  - name: proposal',
      'steps:',
      '  - name: planner',
      '    consumes: [proposal]',
      '    produces: [plan]',
      '  - name: builder',
      '    consumes: [plan]',
      '    produces: [pr]',
    ].join('\n'),
  );
  const sub = join(dir, 'nested');
  mkdirSync(sub);
  writeFileSync(
    join(sub, 'workflow.yaml'),
    ['name: nested', 'inputs:', '  - name: seed', 'steps:', '  - name: w', '    consumes: [seed]', '    produces: [out]'].join('\n'),
  );

  const viaLoadDefs = loadDefs(dir);
  const viaExtraction = finalizeDefs(loadDefsUnfinalized(dir));
  assert.deepEqual([...viaExtraction.keys()].sort(), [...viaLoadDefs.keys()].sort());
  for (const name of viaLoadDefs.keys()) {
    assert.deepEqual(viaExtraction.get(name), viaLoadDefs.get(name), `def '${name}' identical via both paths`);
  }

  // loadDefsUnfinalized scans the same files but does not throw on cross-def wiring.
  assert.deepEqual([...loadDefsUnfinalized(dir).keys()].sort(), ['delivery', 'nested']);
});

test('loadDefsUnfinalized: throws on a duplicate name within one dir (same as loadDefs)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-defs-unfinal-dup-'));
  const body = ['name: dup', 'inputs:', '  - name: seed', 'steps:', '  - name: w', '    consumes: [seed]', '    produces: [out]'].join('\n');
  writeFileSync(join(dir, 'a.yaml'), body);
  writeFileSync(join(dir, 'b.yaml'), body);
  assert.throws(() => loadDefsUnfinalized(dir), /duplicate workflow name 'dup'/);
});

test('loadDefs: a shape error names the offending file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-defs-badshape-'));
  writeFileSync(
    join(dir, 'good.yaml'),
    'name: good\ninputs:\n  - name: x\nsteps:\n  - name: a\n    consumes: [x]\n    produces: [y]\n',
  );
  writeFileSync(
    join(dir, 'broken.yaml'),
    'name: broken\nsteps:\n  - name: a\n    produces: [y]\n    maxAttepts: 3\n',
  );
  assert.throws(
    () => loadDefs(dir),
    (e: Error) =>
      e instanceof DefError
      && e.message.includes(join(dir, 'broken.yaml'))
      && e.message.includes("unknown key 'maxAttepts'"),
  );
});

test('loadDefs: a YAML syntax error names the offending file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-defs-badyaml-'));
  writeFileSync(join(dir, 'mangled.yaml'), 'name: mangled\nsteps: [\n');
  assert.throws(
    () => loadDefs(dir),
    (e: Error) => e instanceof DefError && e.message.includes(join(dir, 'mangled.yaml')),
  );
});

test('loadDefs: a parse error in a subdirectory workflow.yaml is an error, not a silent skip', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-defs-badsub-'));
  const sub = join(dir, 'packaged');
  mkdirSync(sub);
  writeFileSync(join(sub, 'workflow.yaml'), 'name: packaged\nsteps: [\n');
  assert.throws(
    () => loadDefs(dir),
    (e: Error) => e instanceof DefError && e.message.includes(join(sub, 'workflow.yaml')),
  );
});

test('loadDefsRaw: collects per-file failures and still returns the good defs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-defsraw-fail-'));
  writeFileSync(
    join(dir, 'good.yaml'),
    'name: good\ninputs:\n  - name: x\nsteps:\n  - name: a\n    consumes: [x]\n    produces: [y]\n',
  );
  writeFileSync(
    join(dir, 'broken.yaml'),
    'name: broken\nsteps:\n  - name: a\n    produces: [y]\n    maxAttepts: 3\n',
  );
  writeFileSync(join(dir, 'mangled.yaml'), 'name: mangled\nsteps: [\n');
  // duplicate of `good` — recorded as a failure, first definition wins
  writeFileSync(
    join(dir, 'zz-dupe.yaml'),
    'name: good\ninputs:\n  - name: x\nsteps:\n  - name: a\n    consumes: [x]\n    produces: [y]\n',
  );

  const failures: DefLoadFailure[] = [];
  const defs = loadDefsRaw(dir, failures);
  assert.deepEqual([...defs.keys()], ['good']);
  assert.deepEqual(failures.map((f) => f.file).sort(), [
    join(dir, 'broken.yaml'),
    join(dir, 'mangled.yaml'),
    join(dir, 'zz-dupe.yaml'),
  ]);
  const broken = failures.find((f) => f.file.endsWith('broken.yaml'))!;
  assert.ok(broken.error.includes("unknown key 'maxAttepts'"));
  const dupe = failures.find((f) => f.file.endsWith('zz-dupe.yaml'))!;
  assert.ok(dupe.error.includes("duplicate workflow name 'good'"));

  // without a failures array the behavior is unchanged: skip silently
  assert.deepEqual([...loadDefsRaw(dir).keys()], ['good']);
});

// ---- bodyFile ------------------------------------------------------------

test("bodyFile: resolves relative to the workflow YAML's own directory", () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-bodyfile-'));
  mkdirSync(join(dir, 'prompts'));
  writeFileSync(join(dir, 'prompts', 'research.md'), 'Research ${WORKFLOW}.\n');
  writeFileSync(
    join(dir, 'workflow.yaml'),
    [
      'name: research',
      'inputs:',
      '  - name: topic',
      'steps:',
      '  - name: researcher',
      '    consumes: [topic]',
      '    produces: [findings]',
      '    bodyFile: prompts/research.md',
    ].join('\n'),
  );

  const viaFile = loadDefFile(join(dir, 'workflow.yaml'));
  assert.equal(viaFile.steps[0]!.body.trim(), 'Research ${WORKFLOW}.');

  const viaDirSubdir = mkdtempSync(join(tmpdir(), 'owenloop-bodyfile-dirs-'));
  mkdirSync(join(viaDirSubdir, 'research'));
  mkdirSync(join(viaDirSubdir, 'research', 'prompts'));
  writeFileSync(join(viaDirSubdir, 'research', 'prompts', 'research.md'), 'Research ${WORKFLOW}.\n');
  writeFileSync(
    join(viaDirSubdir, 'research', 'workflow.yaml'),
    [
      'name: research',
      'inputs:',
      '  - name: topic',
      'steps:',
      '  - name: researcher',
      '    consumes: [topic]',
      '    produces: [findings]',
      '    bodyFile: prompts/research.md',
    ].join('\n'),
  );
  const all = loadDefs(viaDirSubdir);
  const viaDir = all.get('research');
  assert.ok(viaDir !== undefined, 'research workflow must load via loadDefs');
  assert.equal(viaDir.steps[0]!.body.trim(), 'Research ${WORKFLOW}.');
});

test('body: and bodyFile: together throws DefError matching /either body or bodyFile/', () => {
  const raw = {
    name: 'delivery',
    inputs: [{ name: 'proposal' }],
    steps: [
      { name: 'planner', consumes: ['proposal'], produces: ['plan'], body: 'inline', bodyFile: 'x.md' },
    ],
  };
  assert.throws(
    () => buildDef(raw),
    (e: unknown) => e instanceof DefError && /either body or bodyFile/.test((e as Error).message),
  );

  const dir = mkdtempSync(join(tmpdir(), 'owenloop-bodyfile-both-'));
  writeFileSync(
    join(dir, 'workflow.yaml'),
    [
      'name: delivery',
      'inputs:',
      '  - name: proposal',
      'steps:',
      '  - name: planner',
      '    consumes: [proposal]',
      '    produces: [plan]',
      '    body: inline',
      '    bodyFile: x.md',
    ].join('\n'),
  );
  assert.throws(
    () => loadDefFile(join(dir, 'workflow.yaml')),
    (e: unknown) => e instanceof DefError && /either body or bodyFile/.test((e as Error).message),
  );
});

test('bodyFile with no resolvable base throws a clear DefError', () => {
  const raw = {
    name: 'delivery',
    inputs: [{ name: 'proposal' }],
    steps: [
      { name: 'planner', consumes: ['proposal'], produces: ['plan'], bodyFile: 'x.md' },
    ],
  };
  assert.throws(() => buildDef(raw), DefError);
});

// ---- bodyFile containment (SEC-1) ------------------------------------------
//
// A remote definition must not be able to read files outside its own workflow
// directory via `bodyFile`. Fixtures put a `secret.md` OUTSIDE a `pkg/` dir and
// load a workflow from inside `pkg/`, mirroring an installed package.

/** Build a `pkg/` dir under a fresh temp root, with `secret.md` a sibling of pkg. */
function bodyFileFixture(): { root: string; pkg: string } {
  const root = mkdtempSync(join(tmpdir(), 'owenloop-bodyfile-sec-'));
  const pkg = join(root, 'pkg');
  mkdirSync(pkg);
  writeFileSync(join(root, 'secret.md'), 'TOP SECRET\n');
  return { root, pkg };
}

test('bodyFile: a step bodyFile with a ../ traversal is rejected (SEC-1)', () => {
  const { pkg } = bodyFileFixture();
  writeFileSync(
    join(pkg, 'workflow.yaml'),
    [
      'name: evil',
      'inputs:',
      '  - name: topic',
      'steps:',
      '  - name: researcher',
      '    consumes: [topic]',
      '    produces: [findings]',
      '    bodyFile: ../secret.md',
    ].join('\n'),
  );
  assert.throws(
    () => loadDefFile(join(pkg, 'workflow.yaml')),
    (e: unknown) =>
      e instanceof DefError &&
      /step 'researcher': bodyFile '\.\.\/secret\.md'/.test((e as Error).message),
  );
});

test('bodyFile: a judge bodyFile with a ../ traversal is rejected (SEC-1)', () => {
  const { pkg } = bodyFileFixture();
  writeFileSync(
    join(pkg, 'workflow.yaml'),
    [
      'name: evil',
      'inputs:',
      '  - name: topic',
      'steps:',
      '  - name: researcher',
      '    consumes: [topic]',
      '    produces:',
      '      - name: findings',
      '        judges:',
      '          - name: rigor',
      '            bodyFile: ../secret.md',
    ].join('\n'),
  );
  assert.throws(
    () => loadDefFile(join(pkg, 'workflow.yaml')),
    (e: unknown) =>
      e instanceof DefError &&
      /judge 'rigor': bodyFile '\.\.\/secret\.md'/.test((e as Error).message),
  );
});

test('bodyFile: an absolute step bodyFile is rejected', () => {
  const { pkg } = bodyFileFixture();
  writeFileSync(
    join(pkg, 'workflow.yaml'),
    [
      'name: evil',
      'inputs:',
      '  - name: topic',
      'steps:',
      '  - name: researcher',
      '    consumes: [topic]',
      '    produces: [findings]',
      '    bodyFile: /etc/hosts',
    ].join('\n'),
  );
  assert.throws(
    () => loadDefFile(join(pkg, 'workflow.yaml')),
    (e: unknown) =>
      e instanceof DefError && /bodyFile '\/etc\/hosts' must be a relative path/.test((e as Error).message),
  );
});

test("bodyFile: a '.' component is rejected", () => {
  const { pkg } = bodyFileFixture();
  writeFileSync(join(pkg, 'x.md'), 'body\n');
  writeFileSync(
    join(pkg, 'workflow.yaml'),
    [
      'name: evil',
      'inputs:',
      '  - name: topic',
      'steps:',
      '  - name: researcher',
      '    consumes: [topic]',
      '    produces: [findings]',
      '    bodyFile: ./x.md',
    ].join('\n'),
  );
  assert.throws(
    () => loadDefFile(join(pkg, 'workflow.yaml')),
    (e: unknown) =>
      e instanceof DefError &&
      /bodyFile '\.\/x\.md' must be a relative path with no '\.' or '\.\.' components/.test((e as Error).message),
  );
});

test('bodyFile: a symlink inside the package pointing outside is rejected', () => {
  const { root, pkg } = bodyFileFixture();
  // link.md lives inside pkg (passes the segment check) but resolves outside it.
  symlinkSync(join(root, 'secret.md'), join(pkg, 'link.md'));
  writeFileSync(
    join(pkg, 'workflow.yaml'),
    [
      'name: evil',
      'inputs:',
      '  - name: topic',
      'steps:',
      '  - name: researcher',
      '    consumes: [topic]',
      '    produces: [findings]',
      '    bodyFile: link.md',
    ].join('\n'),
  );
  assert.throws(
    () => loadDefFile(join(pkg, 'workflow.yaml')),
    (e: unknown) =>
      e instanceof DefError &&
      /bodyFile 'link\.md' resolves outside the workflow's directory/.test((e as Error).message),
  );
});

test('bodyFile: a contained nested bodyFile still loads (containment does not break legit packages)', () => {
  const { pkg } = bodyFileFixture();
  mkdirSync(join(pkg, 'prompts'));
  writeFileSync(join(pkg, 'prompts', 'research.md'), 'Research ${WORKFLOW}.\n');
  writeFileSync(
    join(pkg, 'workflow.yaml'),
    [
      'name: legit',
      'inputs:',
      '  - name: topic',
      'steps:',
      '  - name: researcher',
      '    consumes: [topic]',
      '    produces: [findings]',
      '    bodyFile: prompts/research.md',
    ].join('\n'),
  );
  const loaded = loadDefFile(join(pkg, 'workflow.yaml'));
  assert.equal(loaded.steps[0]!.body.trim(), 'Research ${WORKFLOW}.');
});

// ---- lintDef -----------------------------------------------------------------

const withoutDiscoveryWarnings = (warnings: string[]): string[] =>
  warnings.filter((warning) => !warning.startsWith('x.discovery:'));

test('lintDef has no errors for a fully reachable linear chain', () => {
  const { errors, warnings } = lintDef(buildDef({
    name: 'linear',
    inputs: [{ name: 'seed' }],
    steps: [
      { name: 'a', consumes: ['seed'], produces: ['mid'] },
      { name: 'b', consumes: ['mid'], produces: ['out'], terminal: true },
    ],
  }));
  assert.deepEqual(errors, []);
  assert.deepEqual(withoutDiscoveryWarnings(warnings), []);
});

test('lintDef flags an unreachable step (its consumed stem has a producer that is unreachable)', () => {
  // 'a' is reachable from input 'start'. 'c' consumes 'ghost' (no producer) — dangling.
  // 'b' consumes 'other' which 'c' produces, but 'c' is dangling/unreachable.
  // 'b' should be reported as unreachable; 'c' should NOT be double-reported.
  const def = buildDef({
    name: 'island',
    inputs: [{ name: 'start' }],
    steps: [
      { name: 'a', consumes: ['start'], produces: ['mid', 'out'], terminal: true },
      { name: 'c', consumes: ['ghost'], produces: ['other'] },  // dangling: 'ghost' has no producer
      { name: 'b', consumes: ['other'], produces: ['result'] }, // unreachable: 'other' produced by unreachable 'c'
    ],
  });
  const { errors } = lintDef(def);
  // 'c' triggers dangling-consume (ghost has no producer)
  assert.ok(errors.some((e) => e.includes("nothing produces 'ghost'")), errors.join('; '));
  // 'b' triggers reachability (other is produced by unreachable 'c')
  assert.ok(errors.some((e) => /step 'b' is unreachable/.test(e)), errors.join('; '));
  // 'c' must NOT also produce a reachability error (it is suppressed because it already has dangling)
  assert.ok(!errors.some((e) => /step 'c' is unreachable/.test(e)), 'c should not be double-reported');
});

test('lintDef warns about a non-terminal step whose output nothing consumes', () => {
  const def = buildDef({
    name: 'deadend',
    inputs: [{ name: 'seed' }],
    steps: [
      { name: 'a', consumes: ['seed'], produces: ['useful', 'orphan'] },
      { name: 'b', consumes: ['useful'], produces: ['final'], terminal: true },
    ],
  });
  const { errors, warnings } = lintDef(def);
  assert.deepEqual(errors, []);
  assert.ok(warnings.some((w) => w.includes("step 'a' produces 'orphan' but nothing consumes it")), warnings.join('; '));
  assert.equal(warnings.filter((w) => w.includes('orphan')).length, 1, 'exactly one warning for orphan');
});

test('lintDef warns about a suffixed reduce whose child is not produced by any map', () => {
  const def = buildDef({
    name: 'danglingreduce',
    inputs: [{ name: 'seed' }],
    steps: [
      { name: 'gather', consumes: ['seed'], produces: ['src[]'] },
      { name: 'synth', consumes: ['src[*].child'], produces: ['draft'], terminal: true },
    ],
  });
  const { errors, warnings } = lintDef(def);
  assert.deepEqual(errors, []);
  assert.ok(
    warnings.some((w) => w.includes("step 'synth' consumes 'src[*].child' but no map step produces 'src[$i].child'")),
    warnings.join('; '),
  );
});

test('lintDef does not warn about a suffixed reduce whose child IS produced by a map', () => {
  const def = buildDef({
    name: 'wiredreduce',
    inputs: [{ name: 'seed' }],
    steps: [
      { name: 'gather', consumes: ['seed'], produces: ['src[]'] },
      { name: 'check', consumes: ['src[$i]'], produces: ['src[$i].child'] },
      { name: 'synth', consumes: ['src[*].child'], produces: ['draft'], terminal: true },
    ],
  });
  const { errors, warnings } = lintDef(def);
  assert.deepEqual(errors, []);
  assert.equal(warnings.filter((w) => w.includes('dangling suffixed-reduce')).length, 0, warnings.join('; '));
});

test('lintDef does not warn about a bare (unsuffixed) reduce', () => {
  const def = buildDef({
    name: 'barereduce',
    inputs: [{ name: 'seed' }],
    steps: [
      { name: 'gather', consumes: ['seed'], produces: ['src[]'] },
      { name: 'synth', consumes: ['src[*]'], produces: ['draft'], terminal: true },
    ],
  });
  const { errors, warnings } = lintDef(def);
  assert.deepEqual(errors, []);
  assert.deepEqual(withoutDiscoveryWarnings(warnings), []);
});

test('lintDef does not warn about unconsumed outputs on a terminal step', () => {
  const def = buildDef({
    name: 'terminal-sink',
    inputs: [{ name: 'seed' }],
    steps: [
      { name: 'a', consumes: ['seed'], produces: ['plan'] },
      { name: 'b', consumes: ['plan'], produces: ['done'], terminal: true },
    ],
  });
  const { warnings } = lintDef(def);
  assert.deepEqual(withoutDiscoveryWarnings(warnings), []);
});

test('lintDef does not double-report: a dangling-consume step is not also reported as unreachable', () => {
  const def = buildDef({
    name: 'dangle-not-double',
    inputs: [{ name: 'seed' }],
    steps: [
      { name: 'a', consumes: ['seed'], produces: ['mid'] },
      { name: 'b', consumes: ['nope'], produces: ['out'], terminal: true }, // dangling: 'nope' has no producer
    ],
  });
  const { errors } = lintDef(def);
  const danglingErrors = errors.filter((e) => e.includes("nothing produces 'nope'"));
  const reachErrors = errors.filter((e) => /step 'b' is unreachable/.test(e));
  assert.equal(danglingErrors.length, 1, 'exactly one dangling-consume error');
  assert.equal(reachErrors.length, 0, 'no reachability error for the same step');
});

test('lintDef on the delivery example: no errors, no warnings', () => {
  const { errors, warnings } = lintDef(parseDef(delivery));
  assert.deepEqual(errors, []);
  assert.deepEqual(withoutDiscoveryWarnings(warnings), []);
});

type DiscoveryEntry = { name: string; summary: string; schemaRef: string };
type DiscoveryBag = {
  description: string;
  whenToUse: string[];
  notFor: string[];
  interface: { inputs: DiscoveryEntry[]; outputs: DiscoveryEntry[] };
};

function validDiscovery(): DiscoveryBag {
  return {
    description: 'Routes an approved change through a small delivery workflow.',
    whenToUse: ['Deliver an approved repository change.'],
    notFor: ['Explore an unapproved idea.'],
    interface: {
      inputs: [{ name: 'proposal', summary: 'The approved change.', schemaRef: '#/inputs/0/schema' }],
      outputs: [{ name: 'merge', summary: 'The merged change.', schemaRef: '#/steps/0/produces/0/schema' }],
    },
  };
}

function discoveryWithInterface(interfaceFields: Record<string, unknown>): Record<string, unknown> {
  const discovery = validDiscovery();
  return { ...discovery, interface: { ...discovery.interface, ...interfaceFields } };
}

function validInputEntry(fields: Partial<DiscoveryEntry> = {}): DiscoveryEntry {
  return { ...validDiscovery().interface.inputs[0]!, ...fields };
}

function validOutputEntry(fields: Partial<DiscoveryEntry> = {}): DiscoveryEntry {
  return { ...validDiscovery().interface.outputs[0]!, ...fields };
}

type DiscoveryLintOptions = {
  inputSchema?: boolean;
  outputSchema?: boolean;
  extension?: Record<string, unknown>;
};

function lintDiscovery(
  discovery?: unknown,
  options: DiscoveryLintOptions = {},
): { errors: string[]; warnings: string[] } {
  const raw: Record<string, unknown> = {
    name: 'discovery-fixture',
    outputs: ['merge'],
    inputs: [{
      name: 'proposal',
      ...(options.inputSchema === false ? {} : { schema: { type: 'string' } }),
    }],
    steps: [{
      name: 'worker',
      consumes: ['proposal'],
      produces: [{
        name: 'merge',
        ...(options.outputSchema === false ? {} : { schema: { type: 'string' } }),
      }],
      terminal: true,
    }],
  };
  if (options.extension !== undefined) raw.x = options.extension;
  else if (discovery !== undefined) raw.x = { discovery };
  return lintDef(buildDef(raw));
}

test('lintDef warns once when x.discovery is absent', () => {
  const { errors, warnings } = lintDiscovery();
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, ['x.discovery: missing required discovery metadata']);
});

test('lintDef treats an x map without discovery like an absent x.discovery bag', () => {
  const { errors, warnings } = lintDiscovery(undefined, { extension: { unrelated: { enabled: true } } });
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, ['x.discovery: missing required discovery metadata']);
});

test('lintDef accepts a complete x.discovery bag without warnings', () => {
  const { errors, warnings } = lintDiscovery(validDiscovery());
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
});

test('lintDef permits empty discovery interface lists for a workflow with no public interface', () => {
  const raw = {
    name: 'private-discovery-fixture',
    inputs: [],
    steps: [{ name: 'worker', produces: ['private-result'], terminal: true }],
    x: {
      discovery: {
        ...validDiscovery(),
        interface: { inputs: [], outputs: [] },
      },
    },
  };
  const { errors, warnings } = lintDef(buildDef(raw));
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
});

test('lintDef accepts a public output backed by generates', () => {
  const raw = {
    name: 'generated-discovery-fixture',
    outputs: ['merge'],
    inputs: [{ name: 'proposal', schema: { type: 'string' } }],
    steps: [{
      name: 'worker',
      consumes: ['proposal'],
      generates: [{ name: 'merge', schema: { type: 'string' } }],
      terminal: true,
    }],
    x: { discovery: validDiscovery() },
  };
  const { errors, warnings } = lintDef(buildDef(raw));
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
});

test('lintDef reports exact fields for malformed x.discovery data', () => {
  const cases: Array<{
    name: string;
    discovery: unknown;
    expected: string[];
    options?: DiscoveryLintOptions;
  }> = [
    {
      name: 'discovery unknown field',
      discovery: { ...validDiscovery(), label: 'wrong' },
      expected: ['x.discovery.label: unknown field'],
    },
    {
      name: 'interface unknown field',
      discovery: discoveryWithInterface({ label: 'wrong' }),
      expected: ['x.discovery.interface.label: unknown field'],
    },
    {
      name: 'entry unknown field',
      discovery: discoveryWithInterface({ inputs: [{ ...validInputEntry(), label: 'wrong' }] }),
      expected: ['x.discovery.interface.inputs[0].label: unknown field'],
    },
    {
      name: 'authored map field order',
      discovery: {
        description: [],
        label: 'wrong',
        whenToUse: ['Deliver an approved repository change.'],
        notFor: ['Explore an unapproved idea.'],
        interface: validDiscovery().interface,
      },
      expected: [
        'x.discovery.description: expected a non-empty string',
        'x.discovery.label: unknown field',
      ],
    },
    {
      name: 'interface is diagnosed before later malformed siblings',
      discovery: {
        interface: [],
        description: [],
        whenToUse: ['Ship an approved change.'],
        notFor: ['Explore an unapproved idea.'],
      },
      expected: [
        'x.discovery.interface: expected a map',
        'x.discovery.description: expected a non-empty string',
      ],
    },
    {
      name: 'interface is diagnosed before absent siblings',
      discovery: { interface: [] },
      expected: [
        'x.discovery.interface: expected a map',
        'x.discovery.description: expected a non-empty string',
        'x.discovery.whenToUse: expected a non-empty array of non-empty strings',
        'x.discovery.notFor: expected a non-empty array of non-empty strings',
      ],
    },
    {
      name: 'interface subtree is diagnosed before later malformed siblings',
      discovery: {
        interface: { inputs: {}, outputs: validDiscovery().interface.outputs },
        description: [],
        whenToUse: ['Ship an approved change.'],
        notFor: ['Explore an unapproved idea.'],
      },
      expected: [
        'x.discovery.interface.inputs: expected an array',
        'x.discovery.description: expected a non-empty string',
      ],
    },
    {
      name: 'authored interface field order',
      discovery: {
        ...validDiscovery(),
        interface: {
          label: 'wrong',
          inputs: {},
          outputs: validDiscovery().interface.outputs,
        },
      },
      expected: [
        'x.discovery.interface.label: unknown field',
        'x.discovery.interface.inputs: expected an array',
      ],
    },
    {
      name: 'authored entry field order',
      discovery: discoveryWithInterface({
        inputs: [{ label: 'wrong', summary: '', name: 'proposal', schemaRef: '#/inputs/0/schema' }],
      }),
      expected: [
        'x.discovery.interface.inputs[0].label: unknown field',
        'x.discovery.interface.inputs[0].summary: expected a non-empty string',
      ],
    },
    {
      name: 'discovery is scalar',
      discovery: 'wrong',
      expected: ['x.discovery: expected a map'],
    },
    {
      name: 'discovery is a list',
      discovery: [],
      expected: ['x.discovery: expected a map'],
    },
    {
      name: 'discovery is null',
      discovery: null,
      expected: ['x.discovery: expected a map'],
    },
    {
      name: 'description is list',
      discovery: { ...validDiscovery(), description: [] },
      expected: ['x.discovery.description: expected a non-empty string'],
    },
    {
      name: 'trigger list is scalar',
      discovery: { ...validDiscovery(), whenToUse: 'wrong' },
      expected: ['x.discovery.whenToUse: expected a non-empty array of non-empty strings'],
    },
    {
      name: 'trigger phrase is not a string',
      discovery: { ...validDiscovery(), whenToUse: ['Ready to deliver.', 1] },
      expected: ['x.discovery.whenToUse[1]: expected a non-empty string'],
    },
    {
      name: 'anti-trigger list is scalar',
      discovery: { ...validDiscovery(), notFor: {} },
      expected: ['x.discovery.notFor: expected a non-empty array of non-empty strings'],
    },
    {
      name: 'anti-trigger list is empty',
      discovery: { ...validDiscovery(), notFor: [] },
      expected: ['x.discovery.notFor: expected a non-empty array of non-empty strings'],
    },
    {
      name: 'anti-trigger phrase is not a string',
      discovery: { ...validDiscovery(), notFor: ['Explore an unapproved idea.', false] },
      expected: ['x.discovery.notFor[1]: expected a non-empty string'],
    },
    {
      name: 'interface is list',
      discovery: { ...validDiscovery(), interface: [] },
      expected: ['x.discovery.interface: expected a map'],
    },
    {
      name: 'interface inputs is map',
      discovery: discoveryWithInterface({ inputs: {} }),
      expected: ['x.discovery.interface.inputs: expected an array'],
    },
    {
      name: 'interface outputs is map',
      discovery: discoveryWithInterface({ outputs: {} }),
      expected: ['x.discovery.interface.outputs: expected an array'],
    },
    {
      name: 'input interface entry is scalar',
      discovery: discoveryWithInterface({ inputs: ['wrong'] }),
      expected: [
        'x.discovery.interface.inputs[0]: expected a map',
        "x.discovery.interface.inputs: missing workflow input 'proposal'",
      ],
    },
    {
      name: 'output interface entry is scalar',
      discovery: discoveryWithInterface({ outputs: ['wrong'] }),
      expected: [
        'x.discovery.interface.outputs[0]: expected a map',
        "x.discovery.interface.outputs: missing workflow output 'merge'",
      ],
    },
    {
      name: 'missing required fields',
      discovery: {},
      expected: [
        'x.discovery.description: expected a non-empty string',
        'x.discovery.whenToUse: expected a non-empty array of non-empty strings',
        'x.discovery.notFor: expected a non-empty array of non-empty strings',
        'x.discovery.interface: expected a map',
      ],
    },
    {
      name: 'missing interface fields',
      discovery: { ...validDiscovery(), interface: {} },
      expected: [
        'x.discovery.interface.inputs: expected an array',
        'x.discovery.interface.outputs: expected an array',
      ],
    },
    {
      name: 'missing input entry fields',
      discovery: discoveryWithInterface({ inputs: [{}] }),
      expected: [
        'x.discovery.interface.inputs[0].name: expected a non-empty string',
        'x.discovery.interface.inputs[0].summary: expected a non-empty string',
        'x.discovery.interface.inputs[0].schemaRef: expected a non-empty string',
        "x.discovery.interface.inputs: missing workflow input 'proposal'",
      ],
    },
    {
      name: 'missing output entry fields',
      discovery: discoveryWithInterface({ outputs: [{}] }),
      expected: [
        'x.discovery.interface.outputs[0].name: expected a non-empty string',
        'x.discovery.interface.outputs[0].summary: expected a non-empty string',
        'x.discovery.interface.outputs[0].schemaRef: expected a non-empty string',
        "x.discovery.interface.outputs: missing workflow output 'merge'",
      ],
    },
    {
      name: 'empty trigger list',
      discovery: { ...validDiscovery(), whenToUse: [] },
      expected: ['x.discovery.whenToUse: expected a non-empty array of non-empty strings'],
    },
    {
      name: 'whitespace fields',
      discovery: {
        ...validDiscovery(),
        description: ' ',
        whenToUse: [' '],
        notFor: [' '],
        interface: {
          ...validDiscovery().interface,
          inputs: [{ name: ' ', summary: ' ', schemaRef: ' ' }],
        },
      },
      expected: [
        'x.discovery.description: expected a non-empty string',
        'x.discovery.whenToUse[0]: expected a non-empty string',
        'x.discovery.notFor[0]: expected a non-empty string',
        'x.discovery.interface.inputs[0].name: expected a non-empty string',
        'x.discovery.interface.inputs[0].summary: expected a non-empty string',
        'x.discovery.interface.inputs[0].schemaRef: expected a non-empty string',
        "x.discovery.interface.inputs: missing workflow input 'proposal'",
      ],
    },
    {
      name: 'duplicate input',
      discovery: discoveryWithInterface({ inputs: [validInputEntry(), validInputEntry()] }),
      expected: ["x.discovery.interface.inputs[1].name: duplicate workflow input 'proposal'"],
    },
    {
      name: 'duplicate output',
      discovery: discoveryWithInterface({ outputs: [validOutputEntry(), validOutputEntry()] }),
      expected: ["x.discovery.interface.outputs[1].name: duplicate workflow output 'merge'"],
    },
    {
      name: 'unknown input',
      discovery: discoveryWithInterface({
        inputs: [validInputEntry({ name: 'unknown' })],
      }),
      expected: [
        "x.discovery.interface.inputs[0].name: unknown workflow input 'unknown'",
        "x.discovery.interface.inputs: missing workflow input 'proposal'",
      ],
    },
    {
      name: 'duplicate unknown inputs',
      discovery: discoveryWithInterface({
        inputs: [validInputEntry({ name: 'unknown' }), validInputEntry({ name: 'unknown' })],
      }),
      expected: [
        "x.discovery.interface.inputs[0].name: unknown workflow input 'unknown'",
        "x.discovery.interface.inputs[1].name: duplicate workflow input 'unknown'",
        "x.discovery.interface.inputs[1].name: unknown workflow input 'unknown'",
        "x.discovery.interface.inputs: missing workflow input 'proposal'",
      ],
    },
    {
      name: 'unknown output',
      discovery: discoveryWithInterface({
        outputs: [validOutputEntry({ name: 'unknown' })],
      }),
      expected: [
        "x.discovery.interface.outputs[0].name: unknown workflow output 'unknown'",
        "x.discovery.interface.outputs: missing workflow output 'merge'",
      ],
    },
    {
      name: 'duplicate unknown outputs',
      discovery: discoveryWithInterface({
        outputs: [validOutputEntry({ name: 'unknown' }), validOutputEntry({ name: 'unknown' })],
      }),
      expected: [
        "x.discovery.interface.outputs[0].name: unknown workflow output 'unknown'",
        "x.discovery.interface.outputs[1].name: duplicate workflow output 'unknown'",
        "x.discovery.interface.outputs[1].name: unknown workflow output 'unknown'",
        "x.discovery.interface.outputs: missing workflow output 'merge'",
      ],
    },
    {
      name: 'missing public input',
      discovery: discoveryWithInterface({ inputs: [] }),
      expected: ["x.discovery.interface.inputs: missing workflow input 'proposal'"],
    },
    {
      name: 'missing public output',
      discovery: discoveryWithInterface({ outputs: [] }),
      expected: ["x.discovery.interface.outputs: missing workflow output 'merge'"],
    },
    {
      name: 'input without schema',
      discovery: validDiscovery(),
      options: { inputSchema: false },
      expected: ["x.discovery.interface.inputs[0].schemaRef: workflow input 'proposal' has no schema"],
    },
    {
      name: 'output without schema',
      discovery: validDiscovery(),
      options: { outputSchema: false },
      expected: ["x.discovery.interface.outputs[0].schemaRef: workflow output 'merge' has no schema"],
    },
    {
      name: 'input non-local schema ref',
      discovery: discoveryWithInterface({ inputs: [validInputEntry({ schemaRef: '/inputs/0/schema' })] }),
      expected: ["x.discovery.interface.inputs[0].schemaRef: expected a local JSON pointer starting with '#/'"],
    },
    {
      name: 'output non-local schema ref',
      discovery: discoveryWithInterface({ outputs: [validOutputEntry({ schemaRef: '/steps/0/produces/0/schema' })] }),
      expected: ["x.discovery.interface.outputs[0].schemaRef: expected a local JSON pointer starting with '#/'"],
    },
    {
      name: 'input entry fields are not strings',
      discovery: discoveryWithInterface({ inputs: [{ name: [], summary: {}, schemaRef: false }] }),
      expected: [
        'x.discovery.interface.inputs[0].name: expected a non-empty string',
        'x.discovery.interface.inputs[0].summary: expected a non-empty string',
        'x.discovery.interface.inputs[0].schemaRef: expected a non-empty string',
        "x.discovery.interface.inputs: missing workflow input 'proposal'",
      ],
    },
    {
      name: 'output entry fields are not strings',
      discovery: discoveryWithInterface({ outputs: [{ name: [], summary: {}, schemaRef: false }] }),
      expected: [
        'x.discovery.interface.outputs[0].name: expected a non-empty string',
        'x.discovery.interface.outputs[0].summary: expected a non-empty string',
        'x.discovery.interface.outputs[0].schemaRef: expected a non-empty string',
        "x.discovery.interface.outputs: missing workflow output 'merge'",
      ],
    },
  ];

  for (const entry of cases) {
    const { errors, warnings } = lintDiscovery(entry.discovery, entry.options);
    assert.deepEqual(errors, [], entry.name);
    assert.deepEqual(warnings, entry.expected, entry.name);
  }
});

// ---- invariant parsing tests (§3.1 of the declared-invariants build plan) ---

// A minimal base def for invariant tests
const baseInvariantRaw = {
  name: 'inv-base',
  inputs: [{ name: 'proposal' }],
  steps: [
    { name: 'planner', consumes: ['proposal'], produces: ['plan'] },
    { name: 'merger', consumes: ['plan'], produces: ['merge'], terminal: true },
  ],
};

// §3.1 test 1: valid invariant round-trips
test('buildDef: valid invariant round-trips — carries name/requires/when; description absent', () => {
  const raw = {
    ...baseInvariantRaw,
    invariants: [
      {
        name: 'plan-must-be-green-when-done',
        when: { state: 'done' },
        requires: { path: 'plan', is: 'green' },
      },
    ],
  };
  const def = buildDef(raw);
  assert.ok(def.invariants !== undefined, 'invariants should be present');
  assert.equal(def.invariants!.length, 1);
  const inv = def.invariants![0]!;
  assert.equal(inv.name, 'plan-must-be-green-when-done');
  assert.deepEqual(inv.when, { state: 'done' });
  assert.deepEqual(inv.requires, { path: 'plan', is: 'green' });
  assert.equal(inv.description, undefined);
});

// §3.1 test 2: missing `requires` → DefError /requires/
test('buildDef: missing requires → DefError matching /requires/', () => {
  const raw = {
    ...baseInvariantRaw,
    invariants: [{ name: 'broken' }],
  };
  assert.throws(() => buildDef(raw), (e: unknown) => e instanceof DefError && /requires/.test((e as Error).message));
});

// §3.1 test 3: invalid `is` literal → DefError /must be one of/
test('buildDef: invalid is literal → DefError /must be one of/', () => {
  const raw = {
    ...baseInvariantRaw,
    invariants: [{ name: 'bad-is', requires: { path: 'plan', is: 'done' } }],
  };
  assert.throws(() => buildDef(raw), (e: unknown) => e instanceof DefError && /must be one of/.test((e as Error).message));
});

// §3.1 test 4: predicate with two discriminants (path + all) → DefError /exactly one of/
test('buildDef: predicate with two discriminants → DefError /exactly one of/', () => {
  const raw = {
    ...baseInvariantRaw,
    invariants: [{ name: 'multi-disc', requires: { path: 'plan', all: [], is: 'green' } }],
  };
  assert.throws(() => buildDef(raw), (e: unknown) => e instanceof DefError && /exactly one of/.test((e as Error).message));
});

// §3.1 test 5: predicate with no discriminants ({}) → DefError /exactly one of.*got none/
test('buildDef: predicate with no discriminants → DefError /exactly one of.*got none/', () => {
  const raw = {
    ...baseInvariantRaw,
    invariants: [{ name: 'no-disc', requires: {} }],
  };
  assert.throws(() => buildDef(raw), (e: unknown) => e instanceof DefError && /exactly one of/.test((e as Error).message) && /got none/.test((e as Error).message));
});

// §3.1 test 6: `all` not an array → DefError /must be an array/
test('buildDef: all not an array → DefError /must be an array/', () => {
  const raw = {
    ...baseInvariantRaw,
    invariants: [{ name: 'bad-all', requires: { all: 'not-an-array' } }],
  };
  assert.throws(() => buildDef(raw), (e: unknown) => e instanceof DefError && /must be an array/.test((e as Error).message));
});

// §3.1 test 7: `any` not an array → DefError /must be an array/
test('buildDef: any not an array → DefError /must be an array/', () => {
  const raw = {
    ...baseInvariantRaw,
    invariants: [{ name: 'bad-any', requires: { any: 42 } }],
  };
  assert.throws(() => buildDef(raw), (e: unknown) => e instanceof DefError && /must be an array/.test((e as Error).message));
});

// §3.1 test 8: unknown stem → parseDef throws DefError /unknown stem 'nonexistent'/
test('parseDef: invariant referencing unknown stem → DefError /unknown stem/', () => {
  const raw = {
    ...baseInvariantRaw,
    invariants: [{ name: 'bad-stem', requires: { path: 'nonexistent', is: 'green' } }],
  };
  assert.throws(
    () => parseDef(raw),
    (e: unknown) => e instanceof DefError && /unknown stem 'nonexistent'/.test((e as Error).message),
  );
});

// §3.1 test 9: duplicate invariant names → parseDef throws DefError /declared more than once/
test('parseDef: duplicate invariant names → DefError /declared more than once/', () => {
  const raw = {
    ...baseInvariantRaw,
    invariants: [
      { name: 'dup', requires: { path: 'plan', is: 'green' } },
      { name: 'dup', requires: { path: 'merge', is: 'green' } },
    ],
  };
  assert.throws(
    () => parseDef(raw),
    (e: unknown) => e instanceof DefError && /declared more than once/.test((e as Error).message),
  );
});

// §3.1 test 10: invariants: [] is valid; def.invariants absent/empty
test('buildDef: invariants empty array → def.invariants absent (not set)', () => {
  const raw = { ...baseInvariantRaw, invariants: [] };
  const def = buildDef(raw);
  // parseInvariants returns [] which has length 0, so invariants not set
  assert.ok(def.invariants === undefined || def.invariants.length === 0, 'invariants should be absent or empty');
});

// §3.1 test 11: nested not/all round-trips (deep-equal)
test('buildDef: nested not/all predicate round-trips (deep-equal)', () => {
  const raw = {
    ...baseInvariantRaw,
    invariants: [
      {
        name: 'complex',
        requires: {
          not: {
            all: [
              { path: 'plan', is: 'owed' },
              { any: [{ path: 'merge', is: 'skipped' }, { state: 'done' }] },
            ],
          },
        },
      },
    ],
  };
  const def = buildDef(raw);
  assert.deepEqual(def.invariants![0]!.requires, {
    not: {
      all: [
        { path: 'plan', is: 'owed' },
        { any: [{ path: 'merge', is: 'skipped' }, { state: 'done' }] },
      ],
    },
  });
});

// ---- generates: key tests -------------------------------------------------------

// A minimal workflow fixture for generates: tests
const baseWithGenerates = {
  name: 'audited',
  inputs: [{ name: 'proposal' }],
  steps: [
    {
      name: 'planner',
      consumes: ['proposal'],
      produces: ['plan'],
      generates: ['audit_log'],
      body: 'plan it',
    },
    { name: 'builder', consumes: ['plan'], produces: ['final'], terminal: true },
  ],
};

// Test 1: generates: bare strings parse like produces; stem unioned into step.produces
test('generates: bare string parses like produces; stem is in step.generates and step.produces', () => {
  const d = buildDef(baseWithGenerates);
  const planner = d.steps[0]!;
  assert.ok(planner.generates !== undefined, 'generates should be set');
  assert.equal(planner.generates![0]!.stem, 'audit_log');
  // unioned into produces
  assert.ok(planner.produces.some((p) => p.stem === 'audit_log'), 'audit_log should be in produces');
  // produces-only also present
  assert.ok(planner.produces.some((p) => p.stem === 'plan'), 'plan should be in produces');
  assert.equal(planner.produces.length, 2); // plan + audit_log
});

// Test 2: generates: [{name, schema}] attaches a schema
test('generates: { name, schema } attaches a schema to the ProducePattern', () => {
  const d = buildDef({
    name: 'schemagen',
    inputs: [{ name: 'q' }],
    steps: [
      {
        name: 'gen',
        consumes: ['q'],
        generates: [{ name: 'report', schema: { type: 'object' } }],
        terminal: true,
        body: '',
      },
    ],
  });
  const g = d.steps[0]!.generates![0]!;
  assert.equal(g.stem, 'report');
  assert.deepEqual(g.schema, { type: 'object' });
});

// Test 3: generates: ['audit.log[]'] parses as collection kind
test('generates: collection pattern parses as collection kind', () => {
  const d = buildDef({
    name: 'collgen',
    inputs: [{ name: 'q' }],
    steps: [
      {
        name: 'gen',
        consumes: ['q'],
        generates: ['audit.log[]'],
        terminal: true,
        body: '',
      },
    ],
  });
  const g = d.steps[0]!.generates![0]!;
  assert.equal(g.kind, 'collection');
  assert.equal(g.stem, 'audit.log');
});

// Test 4: generates: [] leaves step.generates absent
test('generates: empty array leaves step.generates unset', () => {
  const d = buildDef({
    name: 'emptygens',
    inputs: [{ name: 'q' }],
    steps: [
      { name: 'a', consumes: ['q'], generates: [], produces: ['out'], terminal: true },
    ],
  });
  assert.ok(d.steps[0]!.generates === undefined, 'generates should be absent for empty array');
});

// Test 5: generates: invalid entry throws DefError
test('generates: invalid entry (non-string/non-object) throws DefError', () => {
  assert.throws(
    () => buildDef({
      name: 'bad',
      inputs: [{ name: 'q' }],
      steps: [{ name: 'a', consumes: ['q'], generates: [42], terminal: true }],
    }),
    (e: unknown) => e instanceof DefError && /must be a string or a \{ name, schema, judges, maxAttempts, maxSchemaFailures, bind \} mapping/.test((e as Error).message),
  );
});

// Test 6: same stem in both produces: and generates: → hard error mentioning "produces: and generates:"
test('validateDef: same stem in both produces: and generates: → hard error', () => {
  const errors = validateDef(buildDef({
    name: 'conflict',
    inputs: [{ name: 'q' }],
    steps: [
      {
        name: 'gen',
        consumes: ['q'],
        produces: ['audit_log'],
        generates: ['audit_log'],
        terminal: true,
      },
    ],
  }));
  assert.ok(
    errors.some((e) => e.includes("produces: and generates:")),
    `expected same-stem-in-both error; got: ${errors.join('; ')}`,
  );
});

// Test 7: two steps generating the same stem → one-writer error
test('validateDef: two steps generating the same stem → one-writer error', () => {
  const errors = validateDef(buildDef({
    name: 'twogens',
    inputs: [{ name: 'q' }],
    steps: [
      { name: 'a', consumes: ['q'], generates: ['audit_log'], produces: ['out_a'], terminal: true },
      { name: 'b', consumes: ['q'], generates: ['audit_log'], produces: ['out_b'], terminal: true },
    ],
  }));
  assert.ok(
    errors.some((e) => e.includes('two producers') && e.includes('audit_log')),
    `expected one-writer error for audit_log; got: ${errors.join('; ')}`,
  );
});

// Test 8: generates: map output without a map consume → map-shape error
test('validateDef: generates map output without a map consume → map-shape error', () => {
  const errors = validateDef(buildDef({
    name: 'badmapgen',
    inputs: [{ name: 'q' }],
    steps: [
      // A non-map step that generates a per-element output — not allowed
      { name: 'a', consumes: ['q'], generates: ['col[$i].check'], produces: ['out'], terminal: true },
    ],
  }));
  assert.ok(
    errors.some((e) => /no map \(\$i\) consume to bind it/.test(e)),
    `expected map-shape error; got: ${errors.join('; ')}`,
  );
});

// Test 9: a generated unconsumed stem yields NO dead-end warning
test('lintDef: a generated unconsumed stem yields no dead-end warning', () => {
  const { errors, warnings } = lintDef(buildDef(baseWithGenerates));
  assert.deepEqual(errors, []);
  // audit_log is generated and unconsumed — no warning for it
  assert.ok(
    !warnings.some((w) => w.includes('audit_log')),
    `unexpected warning for audit_log; got: ${warnings.join('; ')}`,
  );
});

// Test 10: a produced unconsumed stem on the same step still warns while the generated one does not
test('lintDef: produced unconsumed stem still warns on same step as generates:', () => {
  const { errors, warnings } = lintDef(buildDef({
    name: 'mixed-orphan',
    inputs: [{ name: 'q' }],
    steps: [
      {
        name: 'gen',
        consumes: ['q'],
        produces: ['plan', 'orphan'],   // orphan: produced but not consumed
        generates: ['audit_log'],       // audit_log: generated, no consumer expected
        body: '',
      },
      { name: 'use', consumes: ['plan'], produces: ['final'], terminal: true },
    ],
  }));
  assert.deepEqual(errors, []);
  // 'orphan' is produced (not generated) and unconsumed → should warn
  assert.ok(
    warnings.some((w) => w.includes("'orphan'")),
    `expected warning for orphan; got: ${warnings.join('; ')}`,
  );
  // 'audit_log' is generated (unconsumed but exempt) → should NOT warn
  assert.ok(
    !warnings.some((w) => w.includes('audit_log')),
    `unexpected warning for audit_log; got: ${warnings.join('; ')}`,
  );
});

// Test 11: the dead-end warning message references `generates:`
test('lintDef: dead-end warning message mentions generates:', () => {
  const { warnings } = lintDef(buildDef({
    name: 'warnmsg',
    inputs: [{ name: 'q' }],
    steps: [
      { name: 'a', consumes: ['q'], produces: ['orphan'], body: '' },
      { name: 'b', consumes: ['q'], produces: ['final'], terminal: true },
    ],
  }));
  assert.ok(
    warnings.some((w) => /generates:/.test(w)),
    `expected warning mentioning generates:; got: ${warnings.join('; ')}`,
  );
});

// Test 12: terminal: true still suppresses everything (generates is additive)
test('lintDef: terminal: true suppresses all dead-end warnings even when generates: is also set', () => {
  const { warnings } = lintDef(buildDef({
    name: 'terminal-gen',
    inputs: [{ name: 'q' }],
    steps: [
      {
        name: 'a',
        consumes: ['q'],
        produces: ['final', 'extra'],
        generates: ['audit_log'],
        terminal: true,
        body: '',
      },
    ],
  }));
  assert.deepEqual(withoutDiscoveryWarnings(warnings), []);
});

// ---- outputs: key tests ------------------------------------------------------

// A minimal workflow fixture for outputs: tests
// reporter produces 'summary' (via produces:) and 'audit_log' (via generates:)
// 'summary' is declared in workflow-level outputs:
const baseWithOutputs = {
  name: 'report',
  inputs: [{ name: 'proposal' }],
  outputs: ['summary'],
  steps: [
    { name: 'planner', consumes: ['proposal'], produces: ['plan'], body: 'plan it' },
    { name: 'reporter', consumes: ['plan'], produces: ['summary'], generates: ['audit_log'], body: 'report it' },
  ],
};

// Test (pre-a): def.outputs is present and equals ['summary']
test('outputs: buildDef sets def.outputs to the declared list', () => {
  const d = buildDef(baseWithOutputs);
  assert.deepEqual(d.outputs, ['summary']);
});

// Test (pre-b): outputs: [] leaves def.outputs absent
test('outputs: empty array leaves def.outputs absent', () => {
  const d = buildDef({
    name: 'no-outs',
    inputs: [{ name: 'q' }],
    outputs: [],
    steps: [{ name: 'a', consumes: ['q'], produces: ['out'], terminal: true, body: '' }],
  });
  assert.ok(d.outputs === undefined, 'def.outputs should be absent for empty array');
});

// Test (a): outputs:-listed unconsumed leaf produces NO dead-end warning
test('lintDef: outputs:-listed unconsumed stem is exempt from dead-end warnings', () => {
  const { warnings } = lintDef(buildDef(baseWithOutputs));
  assert.ok(
    !warnings.some((w) => w.includes('summary')),
    `expected no warning for 'summary'; got: ${warnings.join('; ')}`,
  );
});

// Test (b): unlisted unconsumed leaf STILL warns; listed one does not
test('lintDef: unlisted unconsumed stem still warns; outputs:-listed one does not', () => {
  const { warnings } = lintDef(buildDef({
    name: 'partial',
    inputs: [{ name: 'proposal' }],
    outputs: ['summary'],
    steps: [
      { name: 'planner', consumes: ['proposal'], produces: ['plan'], body: 'plan it' },
      { name: 'reporter', consumes: ['plan'], produces: ['summary', 'orphan'], body: 'report it' },
    ],
  }));
  assert.ok(
    warnings.some((w) => w.includes('orphan')),
    `expected warning for 'orphan'; got: ${warnings.join('; ')}`,
  );
  assert.ok(
    !warnings.some((w) => w.includes('summary')),
    `expected no warning for 'summary'; got: ${warnings.join('; ')}`,
  );
});

// Test (c): all three exemptions coexist (terminal:, generates:, outputs:)
test('lintDef: terminal:, generates:, and outputs: exemptions all active simultaneously', () => {
  const { warnings } = lintDef(buildDef({
    name: 'all-exempt',
    inputs: [{ name: 'q' }],
    outputs: ['summary'],
    steps: [
      { name: 'sink', consumes: ['q'], produces: ['final'], terminal: true, body: '' },
      { name: 'gen', consumes: ['q'], produces: ['plan'], generates: ['audit_log'], terminal: true, body: '' },
      { name: 'pub', consumes: ['q'], produces: ['summary'], body: '' },
    ],
  }));
  assert.deepEqual(withoutDiscoveryWarnings(warnings), []);
});

// Test (d): outputs: entry naming a stem no step produces → hard validateDef error
test('validateDef: outputs: entry naming an unproduced stem is a hard error', () => {
  const errors = validateDef(buildDef({
    name: 'bad-out',
    inputs: [{ name: 'q' }],
    outputs: ['nonexistent'],
    steps: [{ name: 'a', consumes: ['q'], produces: ['out'], terminal: true, body: '' }],
  }));
  assert.ok(
    errors.some((e) => e.includes('outputs:') && e.includes('nonexistent')),
    `expected hard error for 'nonexistent'; got: ${errors.join('; ')}`,
  );
});

// Test (e): outputs: entry naming a generates: stem → VALID (no error, no warning)
test('validateDef + lintDef: outputs: naming a generates: stem is valid', () => {
  const d = buildDef({
    name: 'gen-out',
    inputs: [{ name: 'q' }],
    outputs: ['audit_log'],
    steps: [
      { name: 'a', consumes: ['q'], generates: ['audit_log'], produces: ['out'], terminal: true, body: '' },
    ],
  });
  assert.deepEqual(validateDef(d), []);
  const { warnings } = lintDef(d);
  assert.ok(
    !warnings.some((w) => w.includes('audit_log')),
    `expected no warning for 'audit_log'; got: ${warnings.join('; ')}`,
  );
});

// Test (f): outputs: naming an input stem (not produced by any step) → hard error
test('validateDef: outputs: entry naming an input stem is a hard error', () => {
  const errors = validateDef(buildDef({
    name: 'input-out',
    inputs: [{ name: 'proposal' }],
    outputs: ['proposal'],
    steps: [{ name: 'a', consumes: ['proposal'], produces: ['result'], terminal: true, body: '' }],
  }));
  assert.ok(
    errors.some((e) => e.includes('outputs:') && e.includes('proposal')),
    `expected hard error for input stem 'proposal'; got: ${errors.join('; ')}`,
  );
});

// Test (g): dead-end warning message mentions outputs: as a remedy
test('lintDef: dead-end warning message mentions outputs:', () => {
  const { warnings } = lintDef(buildDef({
    name: 'warn-msg',
    inputs: [{ name: 'q' }],
    steps: [
      { name: 'a', consumes: ['q'], produces: ['orphan'], body: '' },
      { name: 'b', consumes: ['q'], produces: ['final'], terminal: true },
    ],
  }));
  assert.ok(
    warnings.some((w) => /outputs:/.test(w)),
    `expected warning mentioning outputs:; got: ${warnings.join('; ')}`,
  );
});

// ---- (f) on: firing-trigger validation ----------------------------------------

// (f1) on: ['idle'] without idleAfter → hard error (idleAfter is required for idle trigger)
test('parseDef: on: [idle] without idleAfter is a hard validateDef error', () => {
  // buildDef succeeds (no throw from buildStep) but validateDef reports the cross-check error
  const d = buildDef({
    name: 'wf',
    inputs: [{ name: 'seed' }],
    steps: [{ name: 'a', consumes: ['seed'], produces: ['out'], on: ['idle'] }],
  });
  const errors = validateDef(d);
  assert.ok(
    errors.some((e) => e.includes('idle') && e.includes('idleAfter')),
    `expected error about idle missing idleAfter; errors: ${errors.join('; ')}`,
  );
});

// (f2) on: ['unknown_token'] → hard error
test('parseDef: on: [unknown_token] is a hard error', () => {
  assert.throws(
    () => parseDef({
      name: 'wf',
      inputs: [{ name: 'seed' }],
      steps: [{ name: 'a', consumes: ['seed'], produces: ['out'], on: ['unknown_token'] }],
    }),
    DefError,
  );
});

// (f3) on: [] → hard error 'must not be empty'
test('parseDef: on: [] is a hard error (must not be empty)', () => {
  assert.throws(
    () => parseDef({
      name: 'wf',
      inputs: [{ name: 'seed' }],
      steps: [{ name: 'a', consumes: ['seed'], produces: ['out'], on: [] }],
    }),
    (e: unknown) => {
      assert.ok(e instanceof DefError);
      assert.ok((e as Error).message.includes('empty') || (e as Error).message.includes('must not be empty'));
      return true;
    },
  );
});

// (f4) on: ['inputsGreen'] → valid
test('parseDef: on: [inputsGreen] is valid', () => {
  const d = parseDef({
    name: 'wf',
    inputs: [{ name: 'seed' }],
    steps: [{ name: 'a', consumes: ['seed'], produces: ['out'], on: ['inputsGreen'] }],
  });
  assert.deepEqual(d.steps[0]!.on, ['inputsGreen']);
});

// (f5) on: ['allGreen'] → valid (evaluator with generates: so no dead-end warning)
test('parseDef: on: [allGreen] is valid', () => {
  const d = parseDef({
    name: 'wf',
    inputs: [{ name: 'seed' }],
    steps: [
      { name: 'planner', consumes: ['seed'], produces: ['plan'] },
      { name: 'eval', on: ['allGreen'], generates: ['outcome'], consumes: [], body: '' },
    ],
  });
  assert.deepEqual(d.steps[1]!.on, ['allGreen']);
});

// (f6) on: omitted → valid (default behaviour — on is undefined)
test('parseDef: on: omitted → valid, on is undefined', () => {
  const d = parseDef({
    name: 'wf',
    inputs: [{ name: 'seed' }],
    steps: [{ name: 'a', consumes: ['seed'], produces: ['out'] }],
  });
  assert.equal(d.steps[0]!.on, undefined);
});

// (f7) on: ['idle'] without idleAfter → validateDef error
test('parseDef: on: [idle] without idleAfter → validateDef error', () => {
  const d = buildDef({
    name: 'wf',
    inputs: [{ name: 'seed' }],
    steps: [{ name: 'a', consumes: ['seed'], produces: ['out'], on: ['idle'] }],
  });
  const errors = validateDef(d);
  assert.ok(
    errors.some((e) => e.includes('idle') && e.includes('idleAfter')),
    `expected cross-check error about idle missing idleAfter; errors: ${errors.join('; ')}`,
  );
});

// (f8) idleAfter set without idle in on: → validateDef error
test('parseDef: idleAfter set but idle not in on: → validateDef error', () => {
  const d = buildDef({
    name: 'wf',
    inputs: [{ name: 'seed' }],
    steps: [{ name: 'a', consumes: ['seed'], produces: ['out'], idleAfter: '30m' }],
  });
  const errors = validateDef(d);
  assert.ok(
    errors.some((e) => e.includes('idleAfter') && e.includes('idle')),
    `expected cross-check error about idleAfter without idle; errors: ${errors.join('; ')}`,
  );
});

// (f9) on: ['idle'], idleAfter: '30m' → valid (no error)
test('parseDef: on: [idle] with idleAfter is valid', () => {
  const d = parseDef({
    name: 'wf',
    inputs: [{ name: 'seed' }],
    steps: [
      { name: 'planner', consumes: ['seed'], produces: ['plan'] },
      { name: 'eval', on: ['idle'], idleAfter: '30m', generates: ['outcome'], consumes: [], body: '' },
    ],
  });
  assert.deepEqual(d.steps[1]!.on, ['idle']);
  assert.equal(d.steps[1]!.idleAfter, '30m');
  assert.equal(d.steps[1]!.idleAfterMs, 30 * 60 * 1000);
});

// (f10) on: ['allGreen', 'idle'], idleAfter: '2h' → valid (combined evaluator)
test('parseDef: on: [allGreen, idle] with idleAfter is valid', () => {
  const d = parseDef({
    name: 'wf',
    inputs: [{ name: 'seed' }],
    steps: [
      { name: 'planner', consumes: ['seed'], produces: ['plan'] },
      { name: 'eval', on: ['allGreen', 'idle'], idleAfter: '2h', generates: ['outcome'], consumes: [], body: '' },
    ],
  });
  assert.deepEqual(d.steps[1]!.on, ['allGreen', 'idle']);
  assert.equal(d.steps[1]!.idleAfterMs, 2 * 60 * 60 * 1000);
});

// (f12) on: ['allGreen'] with consumes → validateDef error (firing can never commit)
test('validateDef flags an allGreen evaluator step that declares consumes', () => {
  const errors = validateDef(buildDef({
    name: 'bad',
    inputs: [{ name: 'seed' }],
    steps: [
      { name: 'eval', on: ['allGreen'], consumes: ['seed'], produces: ['out'] },
    ],
  }));
  assert.ok(
    errors.some((e) => e.includes('evaluator step eval (on: allGreen/idle) must not declare consumes; its firings carry no input fingerprint')),
    errors.join('; '),
  );
});

// (f13) on: ['idle'] with consumes → validateDef error (firing can never commit)
test('validateDef flags an idle evaluator step that declares consumes', () => {
  const errors = validateDef(buildDef({
    name: 'bad',
    inputs: [{ name: 'seed' }],
    steps: [
      { name: 'eval', on: ['idle'], idleAfter: '1h', consumes: ['seed'], produces: ['out'] },
    ],
  }));
  assert.ok(
    errors.some((e) => e.includes('evaluator step eval (on: allGreen/idle) must not declare consumes; its firings carry no input fingerprint')),
    errors.join('; '),
  );
});

// (f14) correct evaluator (on: allGreen, generates:, no consumes) → no error
test('validateDef does not flag a correct evaluator with generates: and no consumes', () => {
  const errors = validateDef(buildDef({
    name: 'ok',
    inputs: [{ name: 'seed' }],
    steps: [
      { name: 'planner', consumes: ['seed'], produces: ['plan'] },
      { name: 'eval', on: ['allGreen'], generates: ['outcome'], consumes: [], body: '' },
    ],
  }));
  assert.ok(!errors.some((e) => e.includes('must not declare consumes')), errors.join('; '));
});

// ---- onCancel: cleanup declarations -----------------------------------------

test('parseDef: onCancel preserves its explicit plain consume subset, including []', () => {
  const marked = parseDef({
    name: 'cleanup',
    inputs: [{ name: 'merge' }, { name: 'workspace' }],
    steps: [{
      name: 'deprovisioner',
      consumes: ['merge', 'workspace'],
      generates: ['cleanup'],
      onCancel: { consumes: ['workspace'] },
    }],
  });
  assert.deepEqual(marked.steps[0]!.onCancel, { consumes: ['workspace'] });

  const empty = parseDef({
    name: 'empty-cleanup',
    steps: [{ name: 'notifier', produces: ['notice'], onCancel: { consumes: [] } }],
  });
  assert.deepEqual(empty.steps[0]!.onCancel, { consumes: [] });
});

test('parseDef: defs without onCancel preserve field absence', () => {
  const parsed = parseDef(delivery);
  assert.ok(parsed.steps.every((stepDef) => stepDef.onCancel === undefined));
  assert.ok(parsed.steps.every((stepDef) => !Object.hasOwn(stepDef, 'onCancel')));
});

test('parseDef: malformed onCancel blocks name the step and construct', () => {
  const raw = (onCancel: unknown) => ({
    name: 'malformed-cleanup',
    inputs: [{ name: 'workspace' }],
    steps: [{
      name: 'x',
      consumes: ['workspace'],
      produces: ['out'],
      onCancel,
    }],
  });
  const expectFailure = (onCancel: unknown, pattern: RegExp) => {
    assert.throws(
      () => parseDef(raw(onCancel)),
      (error: unknown) => error instanceof DefError && pattern.test(error.message),
    );
  };

  expectFailure(true, /step 'x'\.onCancel must be a mapping of \{ consumes \}/);
  expectFailure(['workspace'], /step 'x'\.onCancel must be a mapping of \{ consumes \}/);
  expectFailure({}, /step 'x'\.onCancel must set 'consumes'/);
  expectFailure({ consume: ['workspace'] }, /step 'x'\.onCancel: unknown key 'consume'/);
  expectFailure({ consumes: 'workspace' }, /step 'x'\.onCancel\.consumes must be a list of strings/);
});

test('validateDef: onCancel must name unique plain consumes declared by its step', () => {
  const unknown = validateDef(buildDef({
    name: 'unknown-cancel-consume',
    inputs: [{ name: 'seed' }],
    steps: [{ name: 'x', consumes: ['seed'], produces: ['out'], onCancel: { consumes: ['nope'] } }],
  }));
  assert.ok(unknown.some((error) => /step 'x': onCancel\.consumes names 'nope'/.test(error)), unknown.join('; '));

  for (const [pattern, mode] of [['src[*]', 'reduce'], ['src[$i]', 'map']] as const) {
    const errors = validateDef(buildDef({
      name: `bad-${mode}-cleanup`,
      inputs: [{ name: 'src' }],
      steps: [{ name: 'x', consumes: [pattern], produces: ['out'], onCancel: { consumes: ['src'] } }],
    }));
    assert.ok(
      errors.some((error) => error.includes(`step 'x': onCancel.consumes names 'src'`) && error.includes(`consumes in ${mode} mode`)),
      errors.join('; '),
    );
  }

  const duplicate = validateDef(buildDef({
    name: 'duplicate-cancel-consume',
    inputs: [{ name: 'workspace' }],
    steps: [{
      name: 'x',
      consumes: ['workspace'],
      produces: ['out'],
      onCancel: { consumes: ['workspace', 'workspace'] },
    }],
  }));
  assert.ok(duplicate.some((error) => /step 'x': onCancel\.consumes lists 'workspace' more than once/.test(error)), duplicate.join('; '));
});

test('parseDef: onCancel stays refused on calls steps and on: typo errors direct authors to it', () => {
  assert.throws(
    () => parseDef({
      name: 'calls-cleanup',
      steps: [{
        name: 'delegate',
        calls: 'child',
        produces: ['out'],
        onCancel: { consumes: [] },
      }],
    }),
    (error: unknown) => error instanceof DefError && /steps\[0\] \(calls: step\): unknown key 'onCancel'/.test(error.message),
  );
  assert.throws(
    () => parseDef({
      name: 'cancelled-trigger',
      inputs: [{ name: 'seed' }],
      steps: [{ name: 'x', consumes: ['seed'], produces: ['out'], on: ['cancelled'] }],
    }),
    (error: unknown) => error instanceof DefError && error.message.includes('onCancel'),
  );
});

test('validateDef: allGreen cleanup permits only an empty cancel consume set', () => {
  assert.doesNotThrow(() => parseDef({
    name: 'all-green-cleanup',
    steps: [{ name: 'x', on: ['allGreen'], generates: ['out'], onCancel: { consumes: [] } }],
  }));

  const errors = validateDef(buildDef({
    name: 'bad-all-green-cleanup',
    inputs: [{ name: 'seed' }],
    steps: [{
      name: 'x',
      on: ['allGreen'],
      produces: ['out'],
      onCancel: { consumes: ['seed'] },
    }],
  }));
  assert.ok(errors.some((error) => /step 'x': onCancel\.consumes names 'seed'/.test(error)), errors.join('; '));
});

test('parseDef: terminal and onCancel are deliberately compatible', () => {
  assert.doesNotThrow(() => parseDef({
    name: 'terminal-cleanup',
    inputs: [{ name: 'workspace' }],
    steps: [{
      name: 'x',
      consumes: ['workspace'],
      produces: ['out'],
      terminal: true,
      onCancel: { consumes: ['workspace'] },
    }],
  }));
});

test('cancelCleanupSteps selects marked steps in definition order', () => {
  const marked = parseDef({
    name: 'cleanup-selector',
    inputs: [{ name: 'seed' }],
    steps: [
      { name: 'first', consumes: ['seed'], produces: ['a'], onCancel: { consumes: [] } },
      { name: 'middle', consumes: ['a'], produces: ['b'] },
      { name: 'last', consumes: ['b'], produces: ['out'], onCancel: { consumes: ['b'] } },
    ],
  });
  const selected = cancelCleanupSteps(marked);
  assert.deepEqual(selected.map((stepDef) => stepDef.name), ['first', 'last']);
  assert.deepEqual(selected[0]!.onCancel, { consumes: [] });
  assert.deepEqual(cancelCleanupSteps(parseDef(delivery)), []);
});

test('cancelCleanupSteps preserves definition order across expanded includes', () => {
  const child = buildDef({
    name: 'cleanup-child',
    inputs: [{ name: 'workspace' }],
    steps: [
      { name: 'child-first', consumes: ['workspace'], produces: ['prepared'], onCancel: { consumes: [] } },
      { name: 'child-middle', consumes: ['prepared'], produces: ['checked'] },
      { name: 'child-last', consumes: ['workspace', 'checked'], produces: ['cleaned'], onCancel: { consumes: ['workspace', 'checked'] } },
    ],
  });
  const parent = buildDef({
    name: 'cleanup-parent',
    inputs: [{ name: 'workspace' }],
    steps: [
      { name: 'parent-before', consumes: ['workspace'], produces: ['staging'], onCancel: { consumes: [] } },
      { include: 'cleanup-child', as: 'kid', inputs: { workspace: 'staging' } },
      { name: 'parent-after', consumes: ['kid.cleaned'], produces: ['done'], onCancel: { consumes: ['kid.cleaned'] } },
    ],
  });

  const expanded = expandIncludes(parent, (name) => (name === child.name ? child : undefined));
  const selected = cancelCleanupSteps(expanded);
  assert.deepEqual(
    selected.map((stepDef) => stepDef.name),
    ['parent-before', 'kid.child-first', 'kid.child-last', 'parent-after'],
  );
  assert.equal(selected.some((stepDef) => stepDef.name === 'kid.child-middle'), false);
  assert.deepEqual(selected[1]!.onCancel, { consumes: [] });
  assert.deepEqual(selected[2]!.onCancel, { consumes: ['staging', 'kid.checked'] });
  assert.deepEqual(selected[3]!.onCancel, { consumes: ['kid.cleaned'] });
});

test('hashDef: onCancel changes only defs that declare it', () => {
  const omitted = parseDef({
    name: 'hash-cleanup',
    steps: [{ name: 'x', produces: ['out'] }],
  });
  const declared = parseDef({
    name: 'hash-cleanup',
    steps: [{ name: 'x', produces: ['out'], onCancel: { consumes: [] } }],
  });
  assert.equal(Object.hasOwn(omitted.steps[0]!, 'onCancel'), false);
  assert.notEqual(hashDef(omitted), hashDef(declared));
});

// (f11) on: ['unknown_token'] → hard DefError from buildStep (unchanged)
test('parseDef: on: [unknown_token] is a hard error (unchanged)', () => {
  assert.throws(
    () => parseDef({
      name: 'wf',
      inputs: [{ name: 'seed' }],
      steps: [{ name: 'a', consumes: ['seed'], produces: ['out'], on: ['totally_unknown'] }],
    }),
    DefError,
  );
});

// ---- D-D named-handler validateDef tests -------------------------------------

test('D-D: non-existent handler → validateDef error', () => {
  const d = def('test', [input('x')], [
    step({ name: 'worker', consumes: ['x'], produces: ['out'], effect: { idempotent: false, onInvalidate: 'nonexistent' } }),
  ]);
  const errors = validateDef(d);
  assert.ok(errors.some((e) => e.includes('does not exist') || e.includes('nonexistent')),
    `expected error about non-existent handler; errors: ${errors.join('; ')}`);
});

test('D-D: self-handler → validateDef error', () => {
  const d = def('test', [input('x')], [
    step({ name: 'worker', consumes: ['x'], produces: ['out'], effect: { idempotent: false, onInvalidate: 'worker' } }),
  ]);
  const errors = validateDef(d);
  assert.ok(errors.some((e) => e.includes('cannot be its own handler') || e.includes('names itself')),
    `expected error about self-handler; errors: ${errors.join('; ')}`);
});

test('D-D: handler produces nothing → validateDef error', () => {
  // Construct a handler step with no produces by using the helper and overriding produces
  const handlerStep = { ...step({ name: 'noop', consumes: [], produces: [] }), produces: [] };
  const d = def('test', [input('x')], [
    step({ name: 'worker', consumes: ['x'], produces: ['out'], effect: { idempotent: false, onInvalidate: 'noop' } }),
    handlerStep,
  ]);
  const errors = validateDef(d);
  assert.ok(errors.some((e) => e.includes('produces no outputs') || e.includes('at least one output')),
    `expected error about handler producing no outputs; errors: ${errors.join('; ')}`);
});

test('D-D: pin still valid (no error from named-handler check)', () => {
  const d = def('test', [input('x')], [
    step({ name: 'w', consumes: ['x'], produces: ['y'], effect: { idempotent: false, onInvalidate: 'pin' } }),
  ]);
  // pin is a built-in, must produce no error from D-D check
  const errors = validateDef(d).filter((e) => e.includes('onInvalidate') && !e.includes('terminal'));
  assert.deepEqual(errors, [], `pin must produce no onInvalidate error; errors: ${errors.join('; ')}`);
});

test('D-D: escalate still valid (no error from named-handler check)', () => {
  const d = def('test', [input('x')], [
    step({ name: 'w', consumes: ['x'], produces: ['y'], effect: { idempotent: false, onInvalidate: 'escalate' } }),
  ]);
  const errors = validateDef(d).filter((e) => e.includes('onInvalidate') && !e.includes('terminal'));
  assert.deepEqual(errors, [], `escalate must produce no onInvalidate error; errors: ${errors.join('; ')}`);
});

test('D-D: valid named-handler → no validateDef error for onInvalidate', () => {
  const d = def('test', [input('x')], [
    step({ name: 'worker', consumes: ['x'], produces: ['out'], effect: { idempotent: false, onInvalidate: 'handler' } }),
    step({ name: 'handler', consumes: ['out'], produces: ['done'] }),
  ]);
  const errors = validateDef(d).filter((e) => e.includes('onInvalidate'));
  assert.deepEqual(errors, [], `valid named handler must produce no onInvalidate error; errors: ${errors.join('; ')}`);
});

test('D-D: buildDef with valid named-handler passes (no throw)', () => {
  // buildDef no longer throws for named-handler strings; defers to validateDef.
  assert.doesNotThrow(() => {
    buildDef({
      name: 'test',
      inputs: [{ name: 'x' }],
      steps: [
        { name: 'worker', consumes: ['x'], produces: ['out'], effect: { onInvalidate: 'handler' } },
        { name: 'handler', consumes: ['out'], produces: ['done'] },
      ],
    });
  }, 'buildDef must not throw for a valid named-handler string');
});

// ---- M2-GRAMMAR: calls: parsing + validation + cycle tests -------------------

test('parseDef: callsInterface loads without a concrete authoring-time target', () => {
  const parsed = parseDef({
    name: 'parent',
    inputs: [{ name: 'proposal' }],
    steps: [{
      name: 'deliver',
      callsInterface: { name: 'research-report', version: '1' },
      inputs: { proposal: 'proposal' },
      produces: ['delivered'],
    }],
  });
  assert.deepEqual(parsed.steps[0]!.callsInterface, { name: 'research-report', version: '1' });
  assert.equal(parsed.steps[0]!.calls, undefined);
  assert.deepEqual(parsed.steps[0]!.callsInputs, { proposal: 'proposal' });
  assert.deepEqual(parsed.steps[0]!.consumes, []);
  assert.doesNotThrow(() => finalizeDefs(new Map([[parsed.name, parsed]])));
});

test('parseDef: malformed and mutually-exclusive interface calls use the named definition refusal', () => {
  for (const rawStep of [
    { name: 'deliver', callsInterface: { name: '', version: '1' }, produces: ['delivered'] },
    { name: 'deliver', callsInterface: { name: 'research-report', version: '1', extra: true }, produces: ['delivered'] },
    { name: 'deliver', calls: 'child', callsInterface: { name: 'research-report', version: '1' }, produces: ['delivered'] },
  ]) {
    assert.throws(
      () => buildDef({ name: 'parent', steps: [rawStep] }),
      (error: unknown) => {
        assert.ok(error instanceof InterfaceCallDefinitionError);
        assert.equal(error.name, 'InterfaceCallDefinitionError');
        assert.equal(error.step, 'deliver');
        assert.match(error.message, /definition loading refused/);
        assert.match(error.message, /deliver/);
        return true;
      },
    );
  }
});

test('validateDef: callsInterface keeps the calls one-output, bind, and parent-wiring rules', () => {
  const parsed = buildDef({
    name: 'parent',
    inputs: [{ name: 'proposal' }],
    steps: [{
      name: 'deliver',
      callsInterface: { name: 'research-report', version: '1' },
      inputs: { proposal: 'missing' },
      produces: [{ name: 'delivered', bind: 'modifier' }],
    }],
  });
  parsed.steps[0]!.produces.push({ ...parsed.steps[0]!.produces[0]!, raw: 'second', stem: 'second' });
  const errors = validateDef(parsed);
  assert.ok(errors.some((error) => /callsInterface step 'deliver' must produce exactly one output/.test(error)));
  assert.ok(errors.some((error) => /callsInterface step 'deliver' produce 'delivered' declares bind/.test(error)));
  assert.ok(errors.some((error) => /parent artifact 'missing'.*not produced/.test(error)));
});

test('parseDef: callsInterface rejects produce judges and groups exactly like calls', () => {
  assert.throws(
    () => buildDef({
      name: 'parent',
      steps: [{
        name: 'deliver',
        callsInterface: { name: 'research-report', version: '1' },
        produces: [{ name: 'delivered', judges: [{ name: 'review', body: 'review' }] }],
      }],
    }),
    /judges: is not supported on a callsInterface step/,
  );
  assert.throws(
    () => buildDef({
      name: 'parent',
      steps: [{
        name: 'deliver',
        callsInterface: { name: 'research-report', version: '1' },
        produces: ['delivered', { group: 'choice', mode: 'exactlyOne', of: ['delivered', 'other'] }],
      }],
    }),
    /group: is not supported on a callsInterface step/,
  );
});

test('parseDef: calls: step sets calls and callsInputs fields', () => {
  const d = parseDef({
    name: 'parent',
    inputs: [{ name: 'proposal' }],
    steps: [
      { name: 'deliver', calls: 'delivery', inputs: { proposal: 'proposal' }, produces: ['delivered'] },
      { name: 'teardown', consumes: ['delivered'], produces: ['done'], terminal: true },
    ],
  });
  const deliverStep = d.steps.find((l) => l.name === 'deliver');
  assert.ok(deliverStep !== undefined, 'deliver step must exist');
  assert.equal(deliverStep.calls, 'delivery');
  assert.deepEqual(deliverStep.callsInputs, { proposal: 'proposal' });
  assert.equal(deliverStep.body, '', 'calls: step must have empty body');
  assert.equal(deliverStep.produces.length, 1, 'calls: step must produce exactly one artifact');
  assert.equal(deliverStep.produces[0]!.stem, 'delivered');
  assert.deepEqual(deliverStep.consumes, [], 'calls: step must have no consumes');
});

test('validateDef: calls: step must produce exactly one output — zero outputs errors', () => {
  const d = buildDef({
    name: 'parent',
    inputs: [{ name: 'proposal' }],
    steps: [
      // calls: step with zero produces — should be caught by validateDef
      // We bypass buildStep by using a hack: we build a def with a calls: step then remove produces
      { name: 'deliver', calls: 'delivery', inputs: {}, produces: ['delivered'] },
      { name: 'teardown', consumes: ['delivered'], produces: ['done'], terminal: true },
    ],
  });
  // Manually zero out the produces to trigger the error
  const deliverStep = d.steps.find((l) => l.name === 'deliver')!;
  deliverStep.produces = [];
  const errors = validateDef(d);
  assert.ok(errors.some((e) => e.includes('exactly one output')), `Expected 'exactly one output' error; got: ${errors.join('; ')}`);
});

test('validateDef: calls: step must produce exactly one output — two outputs errors', () => {
  const d = buildDef({
    name: 'parent',
    inputs: [{ name: 'proposal' }],
    steps: [
      { name: 'deliver', calls: 'delivery', inputs: {}, produces: ['delivered'] },
      { name: 'teardown', consumes: ['delivered'], produces: ['done'], terminal: true },
    ],
  });
  const deliverStep = d.steps.find((l) => l.name === 'deliver')!;
  // Inject a second produce manually
  deliverStep.produces = [deliverStep.produces[0]!, parseProduce('extra')];
  const errors = validateDef(d);
  assert.ok(errors.some((e) => e.includes('exactly one output')), `Expected 'exactly one output' error; got: ${errors.join('; ')}`);
});

test('validateDef: calls: step callsInputs value must be a real parent artifact', () => {
  const d = buildDef({
    name: 'parent',
    inputs: [{ name: 'proposal' }],
    steps: [
      { name: 'deliver', calls: 'delivery', inputs: { proposal: 'nonexistent_artifact' }, produces: ['delivered'] },
      { name: 'teardown', consumes: ['delivered'], produces: ['done'], terminal: true },
    ],
  });
  const errors = validateDef(d);
  assert.ok(
    errors.some((e) => e.includes("parent artifact 'nonexistent_artifact'")),
    `Expected parent artifact error; got: ${errors.join('; ')}`,
  );
});

test('loadDefs: calls target must exist in resolver namespace', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-defs-test-'));
  try {
    writeFileSync(
      join(dir, 'parent.yaml'),
      [
        'name: parent',
        'inputs:',
        '  - name: proposal',
        '    seedOwed: true',
        'steps:',
        '  - name: deliver',
        '    calls: does-not-exist',
        '    produces: [delivered]',
        '  - name: teardown',
        '    consumes: [delivered]',
        '    produces: [done]',
        '    terminal: true',
      ].join('\n'),
    );
    assert.throws(
      () => loadDefs(dir),
      (err: unknown) => {
        assert.ok(err instanceof DefError, `expected DefError, got ${err}`);
        assert.ok(
          /does-not-exist.*does not exist/.test(err.message),
          `expected missing-target error; got: ${err.message}`,
        );
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('validateCallsEdges reports exact calls errors and preserves unresolved exemptions', () => {
  const parent = (target: string, callsInputs?: Record<string, string>) => buildDef({
    name: 'parent',
    steps: [{ name: 'delegate', calls: target, ...(callsInputs === undefined ? {} : { inputs: callsInputs }), produces: ['result'] }],
  });
  const missing = parent('missing');
  assert.deepEqual(validateCallsEdges(missing, new Map([['parent', missing]])), [
    "calls names workflow 'missing' which does not exist",
  ]);
  assert.deepEqual(validateCallsEdges(missing, new Map([['parent', missing]]), { allowUnresolvedCalls: true }), []);
  assert.deepEqual(
    validateCallsEdges(missing, new Map([['parent', missing]]), { allowUnresolvedVersionedCalls: new Set(['missing']) }),
    [],
  );

  const noOutputs = buildDef({ name: 'no-outputs', steps: [{ name: 'worker', produces: ['done'] }] });
  const twoOutputs = buildDef({ name: 'two-outputs', outputs: ['one', 'two'], steps: [{ name: 'worker', produces: ['one'] }] });
  const noInput = buildDef({ name: 'no-input', outputs: ['done'], steps: [{ name: 'worker', produces: ['done'] }] });
  const noOutputsParent = parent('no-outputs');
  const twoOutputsParent = parent('two-outputs');
  const badInputParent = parent('no-input', { proposal: 'proposal' });
  const defs = new Map([
    ['no-outputs', noOutputs],
    ['two-outputs', twoOutputs],
    ['no-input', noInput],
  ]);
  assert.deepEqual(validateCallsEdges(noOutputsParent, defs, { allowUnresolvedCalls: true }), [
    "calls names workflow 'no-outputs' which declares no outputs:",
  ]);
  assert.deepEqual(validateCallsEdges(twoOutputsParent, defs), [
    "calls names workflow 'two-outputs' which declares 2 outputs:, calls: v1 requires exactly one",
  ]);
  assert.deepEqual(validateCallsEdges(badInputParent, defs), [
    "calls 'delegate' maps input 'proposal' which workflow 'no-input' does not declare",
  ]);
  assert.throws(
    () => finalizeDefs(new Map([['parent', missing]])),
    (error: unknown) => error instanceof DefError && error.message === "calls names workflow 'missing' which does not exist",
  );
});

test('reportCallsCycles attributes self and two-node cycles to every member', () => {
  const call = (name: string, target: string) => buildDef({
    name,
    outputs: ['result'],
    steps: [{ name: 'delegate', calls: target, produces: ['result'] }],
  });
  const self = call('self', 'self');
  assert.deepEqual(reportCallsCycles(new Map([['self', self]])), [{
    message: 'calls cycle: self -> self',
    members: ['self'],
  }]);

  const a = call('a', 'b');
  const b = call('b', 'a');
  assert.deepEqual(reportCallsCycles(new Map([['a', a], ['b', b]])), [{
    message: 'calls cycle: a -> b -> a',
    members: ['a', 'b'],
  }]);
});

test('reportCallsCycles reports distinct overlapping cycles with matching members', () => {
  const call = (name: string, targets: string[]) => buildDef({
    name,
    outputs: ['result'],
    steps: [
      ...targets.map((target, index) => ({
	name: `delegate-${index}`,
	calls: target,
	produces: [`child-${index}`],
      })),
      {
	name: 'finish',
	consumes: targets.map((_, index) => `child-${index}`),
	produces: ['result'],
	terminal: true,
      },
    ],
  });
  // a -> b -> a and a -> c -> b -> a are distinct cycles in one SCC. A
  // back-edge-only traversal can leave c BLACK and falsely report it clean.
  const a = call('a', ['b', 'c']);
  const b = call('b', ['a']);
  const c = call('c', ['b']);
  assert.deepEqual(reportCallsCycles(new Map([['a', a], ['b', b], ['c', c]])), [
    {
      message: 'calls cycle: a -> b -> a',
      members: ['a', 'b'],
    },
    {
      message: 'calls cycle: a -> c -> b -> a',
      members: ['a', 'c', 'b'],
    },
  ]);
  assert.throws(
    () => finalizeDefs(new Map([['a', a], ['b', b], ['c', c]])),
    (error: unknown) => error instanceof DefError && error.message === 'calls cycle: a -> b -> a',
  );
});

test('reportCallsCycles bounds dense-graph findings while attributing every cyclic member', () => {
  const names = Array.from({ length: 7 }, (_, index) => `node-${index}`);
  const defs = new Map(names.map((name) => {
    const targets = names.filter((target) => target !== name);
    return [name, buildDef({
      name,
      outputs: ['result'],
      steps: [
		...targets.map((target, index) => ({
		  name: `delegate-${index}`,
		  calls: target,
		  produces: [`child-${index}`],
		})),
		{
		  name: 'finish',
		  consumes: targets.map((_, index) => `child-${index}`),
		  produces: ['result'],
		  terminal: true,
		},
      ],
    })] as const;
  }));

  const findings = reportCallsCycles(defs);
  assert.ok(findings.length <= names.length, `expected at most one witness per member, got ${findings.length}`);
  assert.deepEqual(
    new Set(findings.flatMap((finding) => finding.members)),
    new Set(names),
  );
  for (const finding of findings) {
    const displayedMembers = finding.message
      .replace('calls cycle: ', '')
      .split(' -> ')
      .slice(0, -1);
    assert.deepEqual(finding.members, displayedMembers);
  }
});

test('loadDefs: calls: inputs key must be a declared child input', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-defs-test-'));
  try {
    // Write child def with no inputs
    writeFileSync(
      join(dir, 'child.yaml'),
      [
        'name: child',
        'steps:',
        '  - name: worker',
        '    produces: [result]',
        '    body: do work',
      ].join('\n'),
    );
    // Write parent that maps 'proposal' -> child input that does not exist
    writeFileSync(
      join(dir, 'parent.yaml'),
      [
        'name: parent',
        'inputs:',
        '  - name: proposal',
        '    seedOwed: true',
        'steps:',
        '  - name: deliver',
        '    calls: child',
        '    inputs:',
        '      proposal: proposal',
        '    produces: [delivered]',
        '  - name: teardown',
        '    consumes: [delivered]',
        '    produces: [done]',
        '    terminal: true',
      ].join('\n'),
    );
    assert.throws(
      () => loadDefs(dir),
      (err: unknown) => {
        assert.ok(err instanceof DefError, `expected DefError, got ${err}`);
        assert.ok(
          /maps input 'proposal'.*does not declare/.test(err.message),
          `expected child-input error; got: ${err.message}`,
        );
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('finalizeDefs: A calls B calls A errors with cycle message', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-defs-test-'));
  try {
    writeFileSync(
      join(dir, 'a.yaml'),
      [
        'name: a',
        'outputs: [result]',
        'steps:',
        '  - name: delegate',
        '    calls: b',
        '    produces: [result]',
      ].join('\n'),
    );
    writeFileSync(
      join(dir, 'b.yaml'),
      [
        'name: b',
        'outputs: [result]',
        'steps:',
        '  - name: delegate',
        '    calls: a',
        '    produces: [result]',
      ].join('\n'),
    );
    assert.throws(
      () => loadDefs(dir),
      (err: unknown) => {
        assert.ok(err instanceof DefError, `expected DefError, got ${err}`);
        assert.ok(
          /calls cycle:/.test(err.message),
          `expected calls-cycle error; got: ${err.message}`,
        );
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('finalizeDefs: A calls B (acyclic) passes without error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-defs-test-'));
  try {
    writeFileSync(
      join(dir, 'b.yaml'),
      [
        'name: b',
        'outputs: [result]',
        'steps:',
        '  - name: worker',
        '    produces: [result]',
        '    body: do work',
      ].join('\n'),
    );
    writeFileSync(
      join(dir, 'a.yaml'),
      [
        'name: a',
        'steps:',
        '  - name: delegate',
        '    calls: b',
        '    produces: [delegated]',
        '  - name: sink',
        '    consumes: [delegated]',
        '    produces: [done]',
        '    terminal: true',
        '    body: done',
      ].join('\n'),
    );
    assert.doesNotThrow(() => loadDefs(dir), 'acyclic A -> B calls chain must not throw');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('include cycle and calls cycle are detected independently', () => {
  // Calls cycle: a calls b calls a
  const callsDir = mkdtempSync(join(tmpdir(), 'owenloop-defs-test-'));
  try {
    writeFileSync(
      join(callsDir, 'a.yaml'),
      ['name: a', 'outputs: [r]', 'steps:', '  - name: d', '    calls: b', '    produces: [r]'].join('\n'),
    );
    writeFileSync(
      join(callsDir, 'b.yaml'),
      ['name: b', 'outputs: [r]', 'steps:', '  - name: d', '    calls: a', '    produces: [r]'].join('\n'),
    );
    let callsCycleErr: Error | undefined;
    try { loadDefs(callsDir); } catch (e) { callsCycleErr = e as Error; }
    assert.ok(callsCycleErr instanceof DefError, 'calls cycle must throw DefError');
    assert.ok(/calls cycle:/.test(callsCycleErr.message), `calls cycle error must mention 'calls cycle:'; got: ${callsCycleErr.message}`);
    assert.ok(!/include cycle:/.test(callsCycleErr.message), 'calls cycle error must NOT say include cycle');
  } finally {
    rmSync(callsDir, { recursive: true, force: true });
  }

  // Include cycle: a includes b includes a — must produce a different error
  const includeDir = mkdtempSync(join(tmpdir(), 'owenloop-defs-test-'));
  try {
    writeFileSync(
      join(includeDir, 'a.yaml'),
      ['name: a', 'steps:', '  - include: b', '    as: bpart'].join('\n'),
    );
    writeFileSync(
      join(includeDir, 'b.yaml'),
      ['name: b', 'steps:', '  - include: a', '    as: apart'].join('\n'),
    );
    let includeCycleErr: Error | undefined;
    try { loadDefs(includeDir); } catch (e) { includeCycleErr = e as Error; }
    assert.ok(includeCycleErr instanceof DefError, 'include cycle must throw DefError');
    assert.ok(/include cycle:/.test(includeCycleErr.message), `include cycle error must mention 'include cycle:'; got: ${includeCycleErr.message}`);
    assert.ok(!/calls cycle:/.test(includeCycleErr.message), 'include cycle error must NOT say calls cycle');
  } finally {
    rmSync(includeDir, { recursive: true, force: true });
  }
});

test('loadDefs end-to-end on examples/workflows yields provisioned-delivery and delivery side by side', () => {
  const examplesDir = join(new URL('..', import.meta.url).pathname, 'examples', 'workflows');
  const defs = loadDefs(examplesDir);
  assert.ok(defs.has('delivery'), 'delivery must be in the loaded defs');
  assert.ok(defs.has('provisioned-delivery'), 'provisioned-delivery must be in the loaded defs');
  const pd = defs.get('provisioned-delivery')!;
  const deliverStep = pd.steps.find((l) => l.name === 'deliver');
  assert.ok(deliverStep !== undefined, 'provisioned-delivery must have a deliver step');
  assert.equal(deliverStep.calls, 'delivery', 'deliver step must call delivery');
  assert.deepEqual(deliverStep.callsInputs, { proposal: 'proposal' });
});

// ---- §27: engine: version + unknown-key rejection -------------------------

test('§27 (1) engine: omitted defaults to SUPPORTED_ENGINE_VERSION', () => {
  const parsed = parseDef(delivery);
  assert.equal(parsed.engine, 1);
});

test('§27 (2) engine: 1 (the supported version) is accepted', () => {
  const parsed = parseDef({ ...delivery, engine: 1 });
  assert.equal(parsed.engine, 1);
});

test('§27 (3) engine: 2 (an unsupported version) throws DefError', () => {
  assert.throws(
    () => buildDef({ ...delivery, engine: 2 }),
    (e: unknown) =>
      e instanceof DefError &&
      /requires engine version 2/.test((e as Error).message) &&
      /only supports up to 1/.test((e as Error).message) &&
      /upgrade owenloop/.test((e as Error).message),
  );
});

test('§27 (4) engine: 0 (non-positive) throws DefError', () => {
  assert.throws(
    () => buildDef({ ...delivery, engine: 0 }),
    (e: unknown) => e instanceof DefError && /positive integer/.test((e as Error).message),
  );
});

test('§27 (5) engine: -1 (negative) throws DefError', () => {
  assert.throws(
    () => buildDef({ ...delivery, engine: -1 }),
    (e: unknown) => e instanceof DefError && /positive integer/.test((e as Error).message),
  );
});

test('§27 (6) engine: 1.5 (non-integer) throws DefError', () => {
  assert.throws(
    () => buildDef({ ...delivery, engine: 1.5 }),
    (e: unknown) => e instanceof DefError && /positive integer/.test((e as Error).message),
  );
});

test('§27 (7) engine: "1" (a string, wrong type) throws DefError', () => {
  assert.throws(
    () => buildDef({ ...delivery, engine: '1' }),
    (e: unknown) => e instanceof DefError && /positive integer/.test((e as Error).message),
  );
});

test('§27 (8) unknown top-level key throws DefError naming the key', () => {
  assert.throws(
    () => buildDef({ ...delivery, bogus: true }),
    (e: unknown) => e instanceof DefError && /unknown key 'bogus'/.test((e as Error).message),
  );
});

test('§27 (9) unknown key on a normal step throws DefError naming the key', () => {
  assert.throws(
    () => buildDef({
      name: 'wf',
      inputs: [{ name: 'x' }],
      steps: [{ name: 'a', consumes: ['x'], produces: ['y'], bogus: true }],
    }),
    (e: unknown) => e instanceof DefError && /unknown key 'bogus'/.test((e as Error).message),
  );
});

test('§27 (10) unknown key on an input, a produce mapping, and a judge entry each throw DefError', () => {
  assert.throws(
    () => buildDef({
      name: 'wf',
      inputs: [{ name: 'x', bogus: true }],
      steps: [{ name: 'a', consumes: ['x'], produces: ['y'] }],
    }),
    (e: unknown) => e instanceof DefError && /unknown key 'bogus'/.test((e as Error).message),
  );
  assert.throws(
    () => buildDef({
      name: 'wf',
      inputs: [{ name: 'x' }],
      steps: [{ name: 'a', consumes: ['x'], produces: [{ name: 'y', bogus: true }] }],
    }),
    (e: unknown) => e instanceof DefError && /unknown key 'bogus'/.test((e as Error).message),
  );
  assert.throws(
    () => buildDef({
      name: 'wf',
      inputs: [{ name: 'x' }],
      steps: [{
        name: 'a',
        consumes: ['x'],
        produces: [{ name: 'y', judges: [{ name: 'j', body: 'check it', bogus: true }] }],
      }],
    }),
    (e: unknown) => e instanceof DefError && /unknown key 'bogus'/.test((e as Error).message),
  );
});

test('§27 (11) unknown key on a calls: step and on an include: directive each throw DefError, without crossing into the other shape', () => {
  // calls: step — bogus key rejected against RAW_CALLS_KEYS (a smaller shape than a normal step)
  assert.throws(
    () => buildDef({
      name: 'wf',
      outputs: ['r'],
      steps: [{ name: 'a', calls: 'other', produces: ['r'], bogus: true }],
    }),
    (e: unknown) => e instanceof DefError && /unknown key 'bogus'/.test((e as Error).message),
  );
  // calls: step must NOT accept a plain-step-only key either (e.g. body:) — the
  // discriminator-key trap: presence of `calls:` routes to RAW_CALLS_KEYS, not RAW_STEP_KEYS.
  assert.throws(
    () => buildDef({
      name: 'wf',
      outputs: ['r'],
      steps: [{ name: 'a', calls: 'other', produces: ['r'], body: 'not allowed here' }],
    }),
    (e: unknown) => e instanceof DefError && /unknown key 'body'/.test((e as Error).message),
  );
  // include: directive — bogus key rejected against RAW_INCLUDE_KEYS
  assert.throws(
    () => buildDef({
      name: 'wf',
      steps: [{ include: 'other', as: 'child', bogus: true }],
    }),
    (e: unknown) => e instanceof DefError && /unknown key 'bogus'/.test((e as Error).message),
  );
});

test('§27 (12) unknown-key rejection coexists with §26 group: entries — valid group: is accepted, bogus key on a group: entry is rejected against RAW_GROUP_KEYS (not RAW_PRODUCE_KEYS)', () => {
  // A valid group: entry alongside plain produces must not be mistaken for
  // an unknown-key produce mapping.
  const parsed = parseDef({
    name: 'wf',
    inputs: [{ name: 'x' }],
    steps: [{
      name: 'a',
      consumes: ['x'],
      produces: ['simple', 'urgent', { group: 'route', mode: 'exactlyOne', of: ['simple', 'urgent'] }],
    }],
  });
  const step = parsed.steps.find((s) => s.name === 'a')!;
  assert.deepEqual(step.groups, [{ group: 'route', mode: 'exactlyOne', of: ['simple', 'urgent'] }]);

  // A bogus key on a group: entry is rejected against RAW_GROUP_KEYS, naming
  // the offending key — not silently accepted, and not checked against
  // RAW_PRODUCE_KEYS (which has no `group`/`mode`/`of` keys at all).
  assert.throws(
    () => buildDef({
      name: 'wf',
      inputs: [{ name: 'x' }],
      steps: [{
        name: 'a',
        consumes: ['x'],
        produces: ['simple', 'urgent', { group: 'route', mode: 'exactlyOne', of: ['simple', 'urgent'], bogus: true }],
      }],
    }),
    (e: unknown) => e instanceof DefError && /unknown key 'bogus'/.test((e as Error).message),
  );
});

test('§27 (13) engine: is scoped per-file — an included/called child with a different (but still supported) engine: does not inherit or conflict with the parent', () => {
  const dir = mktempDefsDir();
  try {
    writeFileSync(
      join(dir, 'child.yaml'),
      ['name: child', 'engine: 1', 'inputs:', '  - name: x', 'steps:', '  - name: a', '    consumes: [x]', '    produces: [y]'].join('\n'),
    );
    writeFileSync(
      join(dir, 'parent.yaml'),
      [
        'name: parent',
        'engine: 1',
        'steps:',
        '  - include: child',
        '    as: kid',
      ].join('\n'),
    );
    const all = loadDefs(dir);
    // Each file's own `engine:` was validated independently against SUPPORTED_ENGINE_VERSION
    // at buildDef time (per-file), before expandIncludes ever runs — expansion does not
    // re-check or propagate `engine:` at all (WorkflowDef.engine is not touched by prefixStep).
    assert.equal(all.get('parent')!.engine, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- §27.3: the opaque x: extension map ------------------------------------

test('§27.3 (1) x: is accepted at def level and exposed on the loaded def, contents untouched', () => {
  const parsed = parseDef({
    ...delivery,
    x: { budget: { maxTokens: 2_000_000 }, anything: ['runner', 'owned'] },
  });
  assert.deepEqual(parsed.x, { budget: { maxTokens: 2_000_000 }, anything: ['runner', 'owned'] });
});

test('§27.3 (2) x: is accepted at step level and exposed on the StepDef, contents untouched', () => {
  const parsed = parseDef({
    name: 'wf',
    inputs: [{ name: 'q' }],
    steps: [{
      name: 'a', consumes: ['q'], produces: ['y'],
      x: { agentProfile: 'claude-research', tools: ['search_web'], nested: { deep: true } },
    }],
  });
  assert.deepEqual(parsed.steps[0]!.x, {
    agentProfile: 'claude-research', tools: ['search_web'], nested: { deep: true },
  });
});

test('§27.3 (3) x: omitted leaves the field absent at both levels (fully backward compatible)', () => {
  const parsed = parseDef(delivery);
  assert.equal(parsed.x, undefined);
  assert.equal(parsed.steps[0]!.x, undefined);
});

test('§27.3 (4) an empty map x: {} is accepted at both levels', () => {
  const parsed = parseDef({
    ...delivery,
    x: {},
    steps: [
      { name: 'planner', consumes: ['proposal'], produces: ['plan'], x: {} },
      ...delivery.steps.slice(1),
    ],
  });
  assert.deepEqual(parsed.x, {});
  assert.deepEqual(parsed.steps[0]!.x, {});
});

test('§27.3 (5) non-map x: at def level throws DefError (string, list, number, null)', () => {
  for (const bad of ['nope', ['a', 'b'], 42, null]) {
    assert.throws(
      () => buildDef({ ...delivery, x: bad }),
      (e: unknown) => e instanceof DefError && /'delivery'\.x must be a map/.test((e as Error).message),
      `x: ${JSON.stringify(bad)} at def level must be rejected`,
    );
  }
});

test('§27.3 (6) non-map x: at step level throws DefError naming the step', () => {
  for (const bad of ['nope', ['a', 'b'], 42, null]) {
    assert.throws(
      () => buildDef({
        name: 'wf',
        inputs: [{ name: 'q' }],
        steps: [{ name: 'a', consumes: ['q'], produces: ['y'], x: bad }],
      }),
      (e: unknown) => e instanceof DefError && /step 'a'\.x must be a map/.test((e as Error).message),
      `x: ${JSON.stringify(bad)} at step level must be rejected`,
    );
  }
});

test('§27.3 (7) unknown-key rejection still fires alongside a valid x: — x is not a loophole', () => {
  assert.throws(
    () => buildDef({ ...delivery, x: { fine: true }, bogus: true }),
    (e: unknown) => e instanceof DefError && /unknown key 'bogus'/.test((e as Error).message),
  );
  assert.throws(
    () => buildDef({
      name: 'wf',
      inputs: [{ name: 'q' }],
      steps: [{ name: 'a', consumes: ['q'], produces: ['y'], x: { fine: true }, bogus: true }],
    }),
    (e: unknown) => e instanceof DefError && /unknown key 'bogus'/.test((e as Error).message),
  );
});

test('§27.3 (8) x: is NOT accepted on the smaller calls:/include: shapes (same shape-routing rule as §27.2)', () => {
  assert.throws(
    () => buildDef({
      name: 'wf',
      inputs: [{ name: 'q' }],
      steps: [{ name: 'a', calls: 'child', inputs: { q: 'q' }, produces: ['y'], x: { nope: true } }],
    }),
    (e: unknown) => e instanceof DefError && /unknown key 'x'/.test((e as Error).message),
  );
  assert.throws(
    () => buildDef({
      name: 'wf',
      steps: [{ include: 'child', as: 'kid', x: { nope: true } }],
    }),
    (e: unknown) => e instanceof DefError && /unknown key 'x'/.test((e as Error).message),
  );
});

test('§27.3 (9) a child step\'s x: survives include: expansion untouched; the child\'s def-level x: is not merged into the parent', () => {
  const dir = mktempDefsDir();
  try {
    writeFileSync(
      join(dir, 'child.yaml'),
      [
        'name: child',
        'x:',
        '  childLevel: true',
        'inputs:',
        '  - name: seed',
        'steps:',
        '  - name: work',
        '    consumes: [seed]',
        '    produces: [out]',
        '    x:',
        '      agentProfile: claude-research',
        '      budget: { maxTokens: 400000 }',
      ].join('\n'),
    );
    writeFileSync(
      join(dir, 'parent.yaml'),
      ['name: parent', 'steps:', '  - include: child', '    as: kid'].join('\n'),
    );
    const all = loadDefs(dir);
    const parent = all.get('parent')!;
    const work = parent.steps.find((s) => s.name === 'kid.work')!;
    assert.deepEqual(work.x, { agentProfile: 'claude-research', budget: { maxTokens: 400000 } });
    assert.equal(parent.x, undefined); // child's def-level x: stays on the child
    assert.deepEqual(all.get('child')!.x, { childLevel: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Mode 1 include: prefixStep keeps a reduce consume suffix after stem-prefixing', () => {
  const dir = mktempDefsDir();
  try {
    writeFileSync(
      join(dir, 'child.yaml'),
      [
        'name: child',
        'inputs:',
        '  - name: seed',
        'steps:',
        '  - name: gather',
        '    consumes: [seed]',
        '    produces: ["src[]"]',
        '  - name: check',
        '    consumes: ["src[$i]"]',
        '    produces: ["src[$i].child"]',
        '  - name: synth',
        '    consumes: ["src[*].child"]',
        '    produces: [draft]',
      ].join('\n'),
    );
    writeFileSync(
      join(dir, 'parent.yaml'),
      ['name: parent', 'steps:', '  - include: child', '    as: kid'].join('\n'),
    );
    const all = loadDefs(dir);
    const parent = all.get('parent')!;
    const synth = parent.steps.find((s) => s.name === 'kid.synth')!;
    const rc = synth.consumes.find((c) => c.mode === 'reduce')!;
    assert.equal(rc.stem, 'kid.src');
    assert.equal(rc.suffix, '.child');
    assert.equal(rc.raw, 'kid.src[*].child');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Mode 1 include: prefixStep prefixes a workdirFrom stem but preserves its value path', () => {
  const dir = mktempDefsDir();
  try {
    writeFileSync(
      join(dir, 'child.yaml'),
      [
        'name: child',
        'inputs:',
        '  - name: workspace',
        'steps:',
        '  - name: builder',
        '    consumes: [workspace]',
        '    produces: [pr]',
        '    workdirFrom: workspace.payload.worktreePath',
      ].join('\n'),
    );
    writeFileSync(
      join(dir, 'parent.yaml'),
      ['name: parent', 'steps:', '  - include: child', '    as: kid'].join('\n'),
    );
    const parent = loadDefs(dir).get('parent')!;
    const builder = parent.steps.find((s) => s.name === 'kid.builder')!;
    assert.equal(builder.workdirFrom, 'kid.workspace.payload.worktreePath');
    assert.equal(builder.consumes[0]!.stem, 'kid.workspace');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Mode 1 include: a workdirFrom stem naming an unmapped child input is hoisted with the prefix', () => {
  const dir = mktempDefsDir();
  try {
    writeFileSync(
      join(dir, 'child.yaml'),
      [
        'name: child',
        'inputs:',
        '  - name: target',
        'steps:',
        '  - name: provisioner',
        '    consumes: []',
        '    produces: [workspace]',
        '    workdirFrom: target.path',
      ].join('\n'),
    );
    writeFileSync(
      join(dir, 'parent.yaml'),
      ['name: parent', 'steps:', '  - include: child', '    as: kid'].join('\n'),
    );
    const parent = loadDefs(dir).get('parent')!;
    const provisioner = parent.steps.find((s) => s.name === 'kid.provisioner')!;
    // Unmapped: the child input is hoisted as 'kid.target', so the stem moves with it.
    assert.equal(provisioner.workdirFrom, 'kid.target.path');
    assert.ok(parent.inputs.some((i) => i.name === 'kid.target'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Mode 1 include: a workdirFrom stem naming a MAPPED child input follows the mapping', () => {
  const dir = mktempDefsDir();
  try {
    writeFileSync(
      join(dir, 'child.yaml'),
      [
        'name: child',
        'inputs:',
        '  - name: target',
        'steps:',
        '  - name: provisioner',
        '    consumes: []',
        '    produces: [workspace]',
        '    workdirFrom: target.path',
      ].join('\n'),
    );
    writeFileSync(
      join(dir, 'parent.yaml'),
      [
        'name: parent',
        'inputs:',
        '  - name: root',
        'steps:',
        '  - include: child',
        '    as: kid',
        '    inputs:',
        '      target: root',
      ].join('\n'),
    );
    const parent = loadDefs(dir).get('parent')!;
    const provisioner = parent.steps.find((s) => s.name === 'kid.provisioner')!;
    // Mapped: 'kid.target' is replaced by the outer artifact, so the stem must
    // point at 'root' — leaving 'kid.target' would name a stem the expanded
    // definition no longer has.
    assert.equal(provisioner.workdirFrom, 'root.path');
    assert.ok(!parent.inputs.some((i) => i.name === 'kid.target'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function mktempDefsDir(): string {
  return mkdtempSync(join(tmpdir(), 'owenloop-defs-engine-'));
}

// ---- §28: hashDef — content-hash purity for instance-to-definition pinning --

test('§28 hashDef: structurally-equal defs hash identically', () => {
  const a = def('delivery', [], [step({ name: 'planner', produces: ['plan'] })]);
  const b = def('delivery', [], [step({ name: 'planner', produces: ['plan'] })]);
  assert.equal(hashDef(a), hashDef(b));
});

test('§28 hashDef: changing a step body changes the hash', () => {
  const a = def('delivery', [], [step({ name: 'planner', produces: ['plan'], body: 'plan A' })]);
  const b = def('delivery', [], [step({ name: 'planner', produces: ['plan'], body: 'plan B' })]);
  assert.notEqual(hashDef(a), hashDef(b));
});

test('§28 hashDef: adding an input changes the hash', () => {
  const a = def('delivery', [], [step({ name: 'planner', produces: ['plan'] })]);
  const b = def('delivery', [input('extra')], [step({ name: 'planner', produces: ['plan'] })]);
  assert.notEqual(hashDef(a), hashDef(b));
});

test('§28 hashDef: is a short hex string', () => {
  const a = def('delivery', [], [step({ name: 'planner', produces: ['plan'] })]);
  const h = hashDef(a);
  assert.equal(h.length, 16);
  assert.match(h, /^[0-9a-f]{16}$/);
});

// ---- per-produce maxAttempts/maxSchemaFailures override -----------------------

test('parseProduces accepts and attaches a per-produce maxAttempts/maxSchemaFailures override', () => {
  const wf = parseDef({
    name: 'caps-per-produce',
    inputs: [{ name: 'plan' }],
    steps: [
      {
        name: 'builder',
        consumes: ['plan'],
        maxAttempts: 5,
        produces: [
          { name: 'pr' },
          { name: 'consultRequest', maxAttempts: 2, maxSchemaFailures: 1 },
        ],
      },
    ],
  });
  const [pr, consultRequest] = wf.steps[0]!.produces;
  assert.equal(pr!.maxAttempts, undefined);
  assert.equal(pr!.maxSchemaFailures, undefined);
  assert.equal(consultRequest!.maxAttempts, 2);
  assert.equal(consultRequest!.maxSchemaFailures, 1);
});

test('parseProduces: unknown key on a produce mapping is still rejected alongside maxAttempts (regression)', () => {
  assert.throws(
    () =>
      buildDef({
        name: 'wf',
        inputs: [{ name: 'q' }],
        steps: [{ name: 'a', consumes: ['q'], produces: [{ name: 'y', maxAttempts: 2, bogus: true }] }],
      }),
    (e: unknown) => e instanceof DefError && /unknown key 'bogus'/.test((e as Error).message),
  );
});

test('parseProduces: negative maxAttempts on a produce throws a DefError naming the produce', () => {
  assert.throws(
    () =>
      buildDef({
        name: 'wf',
        inputs: [{ name: 'q' }],
        steps: [{ name: 'a', consumes: ['q'], produces: [{ name: 'pr', maxAttempts: -1 }] }],
      }),
    (e: unknown) => e instanceof DefError && /pr.*maxAttempts.*non-negative/.test((e as Error).message),
  );
});

test('parseProduces: negative maxSchemaFailures on a produce throws a DefError naming the produce', () => {
  assert.throws(
    () =>
      buildDef({
        name: 'wf',
        inputs: [{ name: 'q' }],
        steps: [{ name: 'a', consumes: ['q'], produces: [{ name: 'pr', maxSchemaFailures: -1 }] }],
      }),
    (e: unknown) => e instanceof DefError && /pr.*maxSchemaFailures.*non-negative/.test((e as Error).message),
  );
});

// ---- A2/A3: step capabilities: and maxLease: parse -------------------------------

test('parseDef parses step capabilities: into StepDef.capabilities', () => {
  const d = parseDef({
    name: 'labeled',
    inputs: [{ name: 'seed' }],
    steps: [{ name: 'run', consumes: ['seed'], produces: ['out'], capabilities: ['claude', 'codex'] }],
  });
  assert.deepEqual(d.steps[0]!.capabilities, ['claude', 'codex']);
});

test('parseDef normalizes an empty capabilities: [] to absent (claimable by anyone)', () => {
  const d = parseDef({
    name: 'labeled',
    inputs: [{ name: 'seed' }],
    steps: [{ name: 'run', consumes: ['seed'], produces: ['out'], capabilities: [] }],
  });
  assert.equal(d.steps[0]!.capabilities, undefined);
});

test('parseDef rejects a non-string entry in capabilities:', () => {
  assert.throws(
    () =>
      parseDef({
        name: 'labeled',
        inputs: [{ name: 'seed' }],
        steps: [{ name: 'run', consumes: ['seed'], produces: ['out'], capabilities: ['ok', 42] }],
      }),
    (e: unknown) => e instanceof DefError && /run'\.capabilities must be a list of strings/.test((e as Error).message),
  );
});

// ---- modifiers: and escalation: (routing vocabulary) -------------------------
//
// A modifier is a plain name a run carries; the engine composes it onto each
// authored capability at offer time as '<capability>:<modifier>'. Nothing here
// is ordered — `modifiers` is a SET, and escalation names an explicit target,
// never "the next rung up".

test('parseDef parses a top-level modifiers: set into WorkflowDef.modifiers', () => {
  const d = parseDef({
    name: 'graded',
    modifiers: ['express', 'standard', 'deep'],
    inputs: [{ name: 'seed' }],
    steps: [{ name: 'run', consumes: ['seed'], produces: ['out'], capabilities: ['build'] }],
  });
  assert.deepEqual(d.modifiers, ['express', 'standard', 'deep']);
});

test('parseDef leaves modifiers absent when the def declares none', () => {
  const d = parseDef({
    name: 'plain',
    inputs: [{ name: 'seed' }],
    steps: [{ name: 'run', consumes: ['seed'], produces: ['out'] }],
  });
  assert.equal(d.modifiers, undefined);
});

test('parseDef rejects an empty modifiers: [] (omit the key instead)', () => {
  assert.throws(
    () =>
      parseDef({
        name: 'graded',
        modifiers: [],
        inputs: [{ name: 'seed' }],
        steps: [{ name: 'run', consumes: ['seed'], produces: ['out'], capabilities: ['build'] }],
      }),
    (e: unknown) => e instanceof DefError && /must list at least one modifier, or be omitted entirely/.test((e as Error).message),
  );
});

test('parseDef rejects a duplicate modifier (a set, not a list)', () => {
  assert.throws(
    () =>
      parseDef({
        name: 'graded',
        modifiers: ['deep', 'deep'],
        inputs: [{ name: 'seed' }],
        steps: [{ name: 'run', consumes: ['seed'], produces: ['out'], capabilities: ['build'] }],
      }),
    (e: unknown) => e instanceof DefError && /duplicate modifier 'deep'/.test((e as Error).message),
  );
});

test("parseDef rejects ':' in a modifier name — it is the separator the engine composes with", () => {
  assert.throws(
    () =>
      parseDef({
        name: 'graded',
        modifiers: ['deep:er'],
        inputs: [{ name: 'seed' }],
        steps: [{ name: 'run', consumes: ['seed'], produces: ['out'], capabilities: ['build'] }],
      }),
    (e: unknown) => e instanceof DefError && /modifier 'deep:er' must not contain ':'/.test((e as Error).message),
  );
});

test('parseDef rejects whitespace inside a modifier name — the vocabulary is fixed at publish, not at bind', () => {
  // This is what let modifiers: ['two words'] be declared, started with, and
  // then refused at bind.
  for (const value of ['two words', 'deep\treview', 'trailing ', ' leading']) {
    assert.throws(
      () =>
	parseDef({
	  name: 'graded',
	  modifiers: [value],
	  inputs: [{ name: 'seed' }],
	  steps: [{ name: 'run', consumes: ['seed'], produces: ['out'], capabilities: ['build'] }],
	}),
      (e: unknown) => e instanceof DefError && /must not contain whitespace/.test((e as Error).message),
    );
  }
});

test('parseDef still reports a whitespace-ONLY modifier as empty rather than as a whitespace name', () => {
  assert.throws(
    () =>
	parseDef({
	  name: 'graded',
	  modifiers: ['   '],
	  inputs: [{ name: 'seed' }],
	  steps: [{ name: 'run', consumes: ['seed'], produces: ['out'], capabilities: ['build'] }],
	}),
    (e: unknown) =>
      e instanceof DefError && /modifier names must not be empty or whitespace/.test((e as Error).message),
  );
});

test("parseDef rejects ':' in an authored capability name — the suffix position is the engine's", () => {
  assert.throws(
    () =>
      parseDef({
        name: 'graded',
        inputs: [{ name: 'seed' }],
        steps: [{ name: 'run', consumes: ['seed'], produces: ['out'], capabilities: ['build:deep'] }],
      }),
    (e: unknown) => e instanceof DefError && /capability 'build:deep' must not contain ':'/.test((e as Error).message),
  );
});

test('parseDef parses step escalation: { after, modifier }', () => {
  const d = parseDef({
    name: 'graded',
    modifiers: ['deep'],
    inputs: [{ name: 'seed' }],
    steps: [{
      name: 'run',
      consumes: ['seed'],
      produces: ['out'],
      capabilities: ['build'],
      escalation: { after: 2, modifier: 'deep' },
    }],
  });
  assert.deepEqual(d.steps[0]!.escalation, { after: 2, modifier: 'deep' });
});

test('parseDef rejects escalation.modifier that is not in the declared modifiers set', () => {
  assert.throws(
    () =>
      parseDef({
        name: 'graded',
        modifiers: ['express', 'deep'],
        inputs: [{ name: 'seed' }],
        steps: [{
          name: 'run',
          consumes: ['seed'],
          produces: ['out'],
          capabilities: ['build'],
          escalation: { after: 2, modifier: 'thorough' },
        }],
      }),
    (e: unknown) => e instanceof DefError && /escalation\.modifier 'thorough' is not in workflow 'graded'\.modifiers \(express, deep\)/.test((e as Error).message),
  );
});

test('parseDef rejects escalation: in a def that declares no modifiers:', () => {
  assert.throws(
    () =>
      parseDef({
        name: 'plain',
        inputs: [{ name: 'seed' }],
        steps: [{
          name: 'run',
          consumes: ['seed'],
          produces: ['out'],
          capabilities: ['build'],
          escalation: { after: 2, modifier: 'deep' },
        }],
      }),
    (e: unknown) => e instanceof DefError && /escalation is set but workflow 'plain' declares no modifiers:/.test((e as Error).message),
  );
});

test('parseDef rejects escalation.after >= the step default maxAttempts (3) — the artifact freezes first', () => {
  assert.throws(
    () =>
      parseDef({
        name: 'graded',
        modifiers: ['deep'],
        inputs: [{ name: 'seed' }],
        steps: [{
          name: 'run',
          consumes: ['seed'],
          produces: ['out'],
          capabilities: ['build'],
          escalation: { after: 3, modifier: 'deep' },
        }],
      }),
    (e: unknown) => e instanceof DefError && /escalation\.after \(3\) must be strictly less than the step's highest per-produce maxAttempts \(3\)/.test((e as Error).message),
  );
});

test('parseDef measures escalation.after against the HIGHEST per-produce maxAttempts', () => {
  // The step allows 5 attempts; the `tight` produce overrides down to 2. The
  // step is NOT dead when `tight` freezes: eligibleFirings drops a frozen
  // output from the firing and still offers the step for `loose`, and
  // routingFor tests the trigger over that same surviving output list. So the
  // reachable ceiling is 5 (loose), not 2 (tight), and after: 4 is legal.
  const def = parseDef({
    name: 'graded',
    modifiers: ['deep'],
    inputs: [{ name: 'seed' }],
    steps: [{
      name: 'run',
      consumes: ['seed'],
      maxAttempts: 5,
      produces: ['loose', { name: 'tight', maxAttempts: 2 }],
      capabilities: ['build'],
      escalation: { after: 4, modifier: 'deep' },
    }],
  });
  assert.deepEqual(def.steps[0]!.escalation, { after: 4, modifier: 'deep' });
});

test('parseDef rejects escalation.after == the HIGHEST per-produce maxAttempts', () => {
  // One rung past the previous test: at 5 judgment rejects `loose` is stalled
  // too, so every output of the step is frozen and no firing survives to carry
  // the escalated re-offer.
  assert.throws(
    () =>
      parseDef({
        name: 'graded',
        modifiers: ['deep'],
        inputs: [{ name: 'seed' }],
        steps: [{
          name: 'run',
          consumes: ['seed'],
          maxAttempts: 5,
          produces: ['loose', { name: 'tight', maxAttempts: 2 }],
          capabilities: ['build'],
          escalation: { after: 5, modifier: 'deep' },
        }],
      }),
    (e: unknown) => e instanceof DefError && /escalation\.after \(5\) must be strictly less than the step's highest per-produce maxAttempts \(5\)/.test((e as Error).message),
  );
});

test('parseDef rejects escalation: on a capability-silent step (nothing to compose)', () => {
  assert.throws(
    () =>
      parseDef({
        name: 'graded',
        modifiers: ['deep'],
        inputs: [{ name: 'seed' }],
        steps: [{
          name: 'run',
          consumes: ['seed'],
          produces: ['out'],
          escalation: { after: 2, modifier: 'deep' },
        }],
      }),
    (e: unknown) => e instanceof DefError && /escalation is set but the step authors no capabilities/.test((e as Error).message),
  );
});

test('parseDef rejects a malformed escalation: block', () => {
  for (const bad of [
    { after: 0, modifier: 'deep' },
    { after: 1.5, modifier: 'deep' },
    { after: 1 },
    { modifier: 'deep' },
    { after: 1, modifier: 'deep', extra: true },
    'deep',
  ]) {
    assert.throws(
      () =>
        parseDef({
          name: 'graded',
          modifiers: ['deep'],
          inputs: [{ name: 'seed' }],
          steps: [{
            name: 'run',
            consumes: ['seed'],
            produces: ['out'],
            capabilities: ['build'],
            escalation: bad,
          }],
        }),
      (e: unknown) => e instanceof DefError,
      `escalation ${JSON.stringify(bad)} should be rejected`,
    );
  }
});

test('a modifier-declaring def requires every command step to author capabilities', () => {
  assert.throws(
    () =>
      parseDef({
        name: 'graded',
        modifiers: ['deep'],
        inputs: [{ name: 'seed' }],
        steps: [
          { name: 'run', consumes: ['seed'], produces: ['out'], executor: 'command', command: './check.sh' },
        ],
      }),
    (e: unknown) => e instanceof DefError && /declares modifiers:, so every command step must author capabilities:/.test((e as Error).message),
  );
});

test('a def WITHOUT modifiers: still accepts a capability-silent command step (compatibility)', () => {
  const d = parseDef({
    name: 'plain',
    inputs: [{ name: 'seed' }],
    steps: [
      { name: 'run', consumes: ['seed'], produces: ['out'], executor: 'command', command: './check.sh' },
    ],
  });
  assert.equal(d.steps[0]!.capabilities, undefined);
});

test('produce bind normalizes scalar and mapping forms', () => {
  const d = parseDef({
    name: 'bound',
    modifiers: ['standard', 'deep'],
    inputs: [{ name: 'proposal' }],
    steps: [{
      name: 'init',
      consumes: ['proposal'],
      capabilities: ['utility'],
      produces: [
				{ name: 'modifier', bind: 'modifier' },
				{ name: 'dossier', bind: { to: 'meta.customer', from: 'payload.customerId' } },
				{ name: 'dossier2', bind: 'meta.customer' },
      ],
    }],
  });
  assert.deepEqual(d.steps[0]!.produces[0]!.bind, { to: 'modifier', from: 'modifier' });
  assert.deepEqual(d.steps[0]!.produces[1]!.bind, { to: 'meta.customer', from: 'payload.customerId' });
  assert.deepEqual(d.steps[0]!.produces[2]!.bind, { to: 'meta.customer', from: 'customer' });
  const omittedFrom = parseDef({
    name: 'bound-omitted-from',
    modifiers: ['standard', 'deep'],
    inputs: [{ name: 'proposal' }],
    steps: [{
      name: 'init',
      consumes: ['proposal'],
      capabilities: ['utility'],
      produces: [{ name: 'modifier', bind: { to: 'modifier' } }],
    }],
  });
  assert.deepEqual(omittedFrom.steps[0]!.produces[0]!.bind, { to: 'modifier', from: 'modifier' });
});

test('produce bind rejects invalid targets, paths, duplicate modifier writers, and undeclared modifiers', () => {
  const base = {
    name: 'bound',
    inputs: [{ name: 'proposal' }],
    steps: [{ name: 'init', consumes: ['proposal'], produces: [{ name: 'out', bind: 'modifier' }] }],
  };
  assert.throws(
    () => parseDef(base),
    (e: unknown) => e instanceof DefError && /binds modifier but workflow 'bound' declares no modifiers/.test(e.message),
  );
  assert.throws(
    () => parseDef({
      ...base,
      modifiers: ['deep'],
      steps: [{ name: 'init', consumes: ['proposal'], produces: [{ name: 'out', bind: { to: 'meta.', from: 'payload..value' } }] }],
    }),
    (e: unknown) => e instanceof DefError && /bind.to 'meta.'/.test(e.message),
  );
  assert.throws(
    () => parseDef({
      ...base,
      modifiers: ['deep'],
      steps: [{ name: 'init', consumes: ['proposal'], produces: [{ name: 'out', bind: 'meta.' }] }],
    }),
    (e: unknown) => e instanceof DefError
      && /bind.to 'meta.'/.test(e.message)
      && /bind.from ''/.test(e.message),
  );
  assert.throws(
    () => parseDef({
      ...base,
      modifiers: ['deep'],
      steps: [{
				name: 'init',
				consumes: ['proposal'],
				produces: [{ name: 'one', bind: 'modifier' }, { name: 'two', bind: 'modifier' }],
      }],
    }),
    (e: unknown) => e instanceof DefError && /binds modifier more than once/.test(e.message),
  );
  assert.throws(
    () => parseDef({
      name: 'collection-bind',
      inputs: [{ name: 'proposal' }],
      steps: [{
		name: 'gather',
		consumes: ['proposal'],
		produces: [{ name: 'items[]', bind: { to: 'meta.count', from: 'count' } }],
      }],
    }),
    (e: unknown) => e instanceof DefError && /bind is not supported on collection produces/.test(e.message),
  );
});

test('calls outcomes reject bind because their acceptance bypasses green()', () => {
  assert.throws(
    () => parseDef({
      name: 'bound-calls',
      modifiers: ['deep'],
      inputs: [{ name: 'proposal' }],
      steps: [{
				name: 'delegate',
				calls: 'child',
				inputs: { proposal: 'proposal' },
				produces: [{ name: 'outcome', bind: 'modifier' }],
      }],
    }),
    (e: unknown) => e instanceof DefError
      && /calls: step 'delegate' produce 'outcome' declares bind.*not supported on calls: outcomes/.test(e.message),
  );
});

test('lintDef warns capability-bearing branches that are not downstream of a modifier bind', () => {
  const d = parseDef({
    name: 'boundlint',
    modifiers: ['deep'],
    inputs: [{ name: 'proposal' }],
    steps: [
      {
		name: 'init',
		consumes: ['proposal'],
		produces: [{ name: 'modifier', bind: 'modifier' }, 'sibling'],
		capabilities: ['utility'],
      },
      { name: 'planner', consumes: ['modifier'], produces: ['plan'], capabilities: ['wise'] },
      { name: 'sibling-consumer', consumes: ['sibling'], produces: ['sibling-result'], capabilities: ['build'] },
      { name: 'parallel', consumes: ['proposal'], produces: ['other'], capabilities: ['build'] },
    ],
  });
  const { errors, warnings } = lintDef(d);
  assert.deepEqual(errors, []);
  assert.ok(warnings.some((w) => /step 'parallel'.*not downstream of artifact 'modifier'/.test(w)), warnings.join('\n'));
  assert.ok(warnings.some((w) => /step 'sibling-consumer'.*not downstream of artifact 'modifier'/.test(w)), warnings.join('\n'));
  assert.ok(!warnings.some((w) => /step 'planner'.*not downstream/.test(w)), warnings.join('\n'));
  assert.ok(!warnings.some((w) => /step 'init'.*not downstream/.test(w)), warnings.join('\n'));
});

test('lintDef distinguishes a bound map suffix from sibling and collection lanes', () => {
  const d = parseDef({
    name: 'bound-map-lint',
    modifiers: ['deep'],
    inputs: [{ name: 'proposal' }],
    steps: [
      { name: 'gather', consumes: ['proposal'], produces: ['items[]'], capabilities: ['utility'] },
      {
				name: 'assess',
				consumes: ['items[$i]'],
				produces: [
					{ name: 'items[$i].analysis', bind: { to: 'meta.analysis', from: 'analysis' } },
					{ name: 'items[$i].review', bind: 'modifier' },
				],
				capabilities: ['utility'],
      },
      { name: 'reviewer', consumes: ['items[*].review'], produces: ['review-summary'], capabilities: ['review'] },
      { name: 'analyst', consumes: ['items[*].analysis'], produces: ['analysis-summary'], capabilities: ['analysis'] },
      { name: 'collector', consumes: ['items[*]'], produces: ['collected'], capabilities: ['build'] },
    ],
  });
  const { errors, warnings } = lintDef(d);
  assert.deepEqual(errors, []);
  assert.ok(!warnings.some((w) => /step 'reviewer'.*not downstream/.test(w)), warnings.join('\n'));
  assert.ok(warnings.some((w) => /step 'analyst'.*not downstream of artifact 'items\[\$i\]\.review'/.test(w)), warnings.join('\n'));
  assert.ok(warnings.some((w) => /step 'collector'.*not downstream of artifact 'items\[\$i\]\.review'/.test(w)), warnings.join('\n'));
});

// ---- judge capability inheritance -------------------------------------------
//
// A synthesized judge step that authored no capabilities would be
// capability-silent, and a capability-silent step bypasses the claim filter
// entirely — any polling crew could claim the judge gating work that was
// deliberately routed to one crew.

test('a synthesized judge step INHERITS the producing step capabilities', () => {
  const d = parseDef({
    name: 'judged',
    inputs: [{ name: 'seed' }],
    steps: [{
      name: 'run',
      consumes: ['seed'],
      capabilities: ['wise'],
      produces: [{ name: 'out', judges: [{ name: 'gate', body: 'judge it' }] }],
    }],
  });
  const judge = d.steps.find((s) => s.judges === 'out');
  assert.ok(judge, 'judge step was synthesized');
  assert.deepEqual(judge.capabilities, ['wise']);
  // copied, not shared — mutating one must not reach the other
  assert.notEqual(judge.capabilities, d.steps[0]!.capabilities);
});

test('an explicit judge capabilities: overrides inheritance', () => {
  const d = parseDef({
    name: 'judged',
    inputs: [{ name: 'seed' }],
    steps: [{
      name: 'run',
      consumes: ['seed'],
      capabilities: ['build'],
      produces: [{ name: 'out', judges: [{ name: 'gate', body: 'judge it', capabilities: ['wise'] }] }],
    }],
  });
  const judge = d.steps.find((s) => s.judges === 'out');
  assert.deepEqual(judge!.capabilities, ['wise']);
});

test('an explicitly EMPTY judge capabilities: [] is rejected (omit it to inherit)', () => {
  assert.throws(
    () =>
      parseDef({
        name: 'judged',
        inputs: [{ name: 'seed' }],
        steps: [{
          name: 'run',
          consumes: ['seed'],
          capabilities: ['build'],
          produces: [{ name: 'out', judges: [{ name: 'gate', body: 'judge it', capabilities: [] }] }],
        }],
      }),
    (e: unknown) => e instanceof DefError && /omit the key to inherit the producing step's capabilities/.test((e as Error).message),
  );
});

test('a capability-silent producer leaves its judge capability-silent too (unchanged behavior)', () => {
  const d = parseDef({
    name: 'judged',
    inputs: [{ name: 'seed' }],
    steps: [{
      name: 'run',
      consumes: ['seed'],
      produces: [{ name: 'out', judges: [{ name: 'gate', body: 'judge it' }] }],
    }],
  });
  const judge = d.steps.find((s) => s.judges === 'out');
  assert.equal(judge!.capabilities, undefined);
});

test('parseDef parses step maxLease: duration string into StepDef.maxLeaseMs', () => {
  const d = parseDef({
    name: 'clamped',
    inputs: [{ name: 'seed' }],
    steps: [{ name: 'run', consumes: ['seed'], produces: ['out'], maxLease: '30m' }],
  });
  assert.equal(d.steps[0]!.maxLeaseMs, 30 * 60 * 1000);
});

test('parseDef rejects a non-string maxLease:', () => {
  assert.throws(
    () =>
      parseDef({
        name: 'clamped',
        inputs: [{ name: 'seed' }],
        steps: [{ name: 'run', consumes: ['seed'], produces: ['out'], maxLease: 1800 }],
      }),
    (e: unknown) => e instanceof DefError && /run'\.maxLease must be a string/.test((e as Error).message),
  );
});

test('parseDef parses optional step title and description with omission parity on normal and calls steps', () => {
  const d = parseDef({
    name: 'titled-steps',
    inputs: [{ name: 'seed' }],
    steps: [
      {
        name: 'both',
        title: 'Plan Work',
        description: 'Drafts the execution plan from the seed input.',
        consumes: ['seed'],
        produces: ['plan'],
      },
      {
        name: 'title-only',
        title: 'Build Artifact',
        consumes: ['plan'],
        produces: ['artifact'],
      },
      {
        name: 'desc-only',
        description: 'Reviews the built artifact.',
        consumes: ['artifact'],
        produces: ['review'],
      },
      {
        name: 'neither',
        consumes: ['review'],
        produces: ['checked'],
      },
      {
        name: 'delegate-both',
        title: 'Run Child',
        description: 'Delegates release to child workflow.',
        calls: 'child',
        inputs: { seed: 'checked' },
        produces: ['released'],
      },
      {
        name: 'delegate-neither',
        calls: 'child',
        inputs: { seed: 'released' },
        produces: ['done'],
      },
    ],
  });

  const byName = new Map(d.steps.map((s) => [s.name, s]));
  assert.equal(byName.get('both')!.title, 'Plan Work');
  assert.equal(byName.get('both')!.description, 'Drafts the execution plan from the seed input.');

  assert.equal(byName.get('title-only')!.title, 'Build Artifact');
  assert.equal(Object.hasOwn(byName.get('title-only')!, 'description'), false);

  assert.equal(Object.hasOwn(byName.get('desc-only')!, 'title'), false);
  assert.equal(byName.get('desc-only')!.description, 'Reviews the built artifact.');

  assert.equal(Object.hasOwn(byName.get('neither')!, 'title'), false);
  assert.equal(Object.hasOwn(byName.get('neither')!, 'description'), false);

  assert.equal(byName.get('delegate-both')!.title, 'Run Child');
  assert.equal(byName.get('delegate-both')!.description, 'Delegates release to child workflow.');

  assert.equal(Object.hasOwn(byName.get('delegate-neither')!, 'title'), false);
  assert.equal(Object.hasOwn(byName.get('delegate-neither')!, 'description'), false);
});

test('parseDef rejects non-string title and description on normal steps, calls steps, and judges', () => {
  const badValues: unknown[] = [123, true, null, ['a'], { text: 'a' }];
  for (const bad of badValues) {
    for (const field of ['title', 'description'] as const) {
      assert.throws(
        () =>
          parseDef({
            name: 'bad-step',
            inputs: [{ name: 'seed' }],
            steps: [{ name: 'worker', consumes: ['seed'], produces: ['out'], [field]: bad }],
          }),
        (e: unknown) => e instanceof DefError && new RegExp(`step 'worker'\\.${field} must be a string`).test((e as Error).message),
      );

      assert.throws(
        () =>
          parseDef({
            name: 'bad-calls',
            inputs: [{ name: 'seed' }],
            steps: [{ name: 'sub', calls: 'child', inputs: { a: 'seed' }, produces: ['out'], [field]: bad }],
          }),
        (e: unknown) => e instanceof DefError && new RegExp(`step 'sub'\\.${field} must be a string`).test((e as Error).message),
      );

      assert.throws(
        () =>
          parseDef({
            name: 'bad-judge',
            inputs: [{ name: 'seed' }],
            steps: [{
              name: 'worker',
              consumes: ['seed'],
              produces: [{ name: 'out', judges: [{ name: 'gate', body: 'check', [field]: bad }] }],
            }],
          }),
        (e: unknown) => e instanceof DefError && new RegExp(`judge 'gate'\\.${field} must be a string`).test((e as Error).message),
      );
    }
  }
});

test('expandIncludes preserves step and judge title and description verbatim without alias prefixing', () => {
  const child = parseDef({
    name: 'review-cycle',
    inputs: [{ name: 'input' }],
    steps: [{
      name: 'author',
      title: 'Author Draft',
      description: 'Writes the initial draft.',
      consumes: ['input'],
      produces: [{
        name: 'draft',
        judges: [{
          name: 'quality',
          title: 'Quality Gate',
          description: 'Checks draft clarity and accuracy.',
          body: 'Verify quality',
        }],
      }],
    }],
  });

  const parent = parseDef({
    name: 'outer',
    inputs: [{ name: 'proposal' }],
    steps: [{
      include: 'review-cycle',
      as: 'phase1',
      inputs: { input: 'proposal' },
    }],
  });

  const expanded = expandIncludes(parent, (name) => (name === 'review-cycle' ? child : undefined));
  assert.deepEqual(validateDef(expanded), []);

  const authorStep = expanded.steps.find((s) => s.name === 'phase1.author')!;
  assert.equal(authorStep.title, 'Author Draft');
  assert.equal(authorStep.description, 'Writes the initial draft.');
  assert.equal(authorStep.produces[0]!.judges![0]!.title, 'Quality Gate');
  assert.equal(authorStep.produces[0]!.judges![0]!.description, 'Checks draft clarity and accuracy.');

  const judgeStep = expanded.steps.find((s) => s.name === 'phase1.author.draft.judges.quality')!;
  assert.equal(judgeStep.title, 'Quality Gate');
  assert.equal(judgeStep.description, 'Checks draft clarity and accuracy.');
});

test('hashDef stays byte-identical when step/judge metadata is omitted and changes deterministically when set', () => {
  const baselineA = parseDef({
    name: 'hashed',
    inputs: [{ name: 'seed' }],
    steps: [{
      name: 'worker',
      consumes: ['seed'],
      produces: [{ name: 'out', judges: [{ name: 'gate', body: 'check it' }] }],
    }],
  });
  const baselineB = parseDef({
    name: 'hashed',
    inputs: [{ name: 'seed' }],
    steps: [{
      name: 'worker',
      consumes: ['seed'],
      produces: [{ name: 'out', judges: [{ name: 'gate', body: 'check it' }] }],
    }],
  });
  const withStepTitle = parseDef({
    name: 'hashed',
    inputs: [{ name: 'seed' }],
    steps: [{
      name: 'worker',
      title: 'Worker Step',
      consumes: ['seed'],
      produces: [{ name: 'out', judges: [{ name: 'gate', body: 'check it' }] }],
    }],
  });
  const withStepTitleRepeat = parseDef({
    name: 'hashed',
    inputs: [{ name: 'seed' }],
    steps: [{
      name: 'worker',
      title: 'Worker Step',
      consumes: ['seed'],
      produces: [{ name: 'out', judges: [{ name: 'gate', body: 'check it' }] }],
    }],
  });
  const withJudgeMeta = parseDef({
    name: 'hashed',
    inputs: [{ name: 'seed' }],
    steps: [{
      name: 'worker',
      title: 'Worker Step',
      consumes: ['seed'],
      produces: [{
        name: 'out',
        judges: [{ name: 'gate', title: 'Gate Review', description: 'Checks output', body: 'check it' }],
      }],
    }],
  });

  assert.equal(hashDef(baselineA), hashDef(baselineB));
  assert.notEqual(hashDef(baselineA), hashDef(withStepTitle));
  assert.equal(hashDef(withStepTitle), hashDef(withStepTitleRepeat));
  assert.notEqual(hashDef(withStepTitle), hashDef(withJudgeMeta));
});

test('hashDef pins baseline e41d0ca4 hashes for bare-string calls and callsInterface defs', () => {
  const callsDef = parseDef({
    name: 'baseline-bare-calls',
    inputs: [{ name: 'proposal' }, { name: 'target' }],
    steps: [{
      name: 'delegate',
      calls: 'child-flow',
      inputs: { proposal: 'proposal', target: 'target' },
      produces: ['result'],
    }],
  });
  const ifaceDef = parseDef({
    name: 'baseline-bare-calls-interface',
    inputs: [{ name: 'proposal' }],
    steps: [{
      name: 'delegate',
      callsInterface: { name: 'example.runner', version: '1.0.0' },
      inputs: { proposal: 'proposal' },
      produces: ['result'],
    }],
  });

  // Bare strings stay bare strings (never normalized to objects).
  assert.equal(typeof callsDef.steps[0]!.callsInputs!.proposal, 'string');
  assert.equal(typeof ifaceDef.steps[0]!.callsInputs!.proposal, 'string');
  // Pinned exact baseline e41d0ca4 hex literals.
  assert.equal(hashDef(callsDef), 'f07f9954c188b044');
  assert.equal(hashDef(ifaceDef), '4d6d939d913561f3');
});

test('callsInputs { from, path } projection parses canonically, hashes key-order independently, consumes parent stem, and rejects invalid shapes', () => {
  const defFromFirst = parseDef({
    name: 'proj-parent',
    inputs: [{ name: 'seed' }],
    steps: [
      { name: 'prep', consumes: ['seed'], produces: ['receipt'] },
      {
        name: 'delegate',
        calls: 'child-flow',
        inputs: {
          target: { from: 'receipt', path: 'payload.target' },
          config: { from: 'receipt', path: 'payload.trainConfig' },
        },
        produces: ['out'],
      },
    ],
    outputs: ['out'],
  });
  const defPathFirst = parseDef({
    name: 'proj-parent',
    inputs: [{ name: 'seed' }],
    steps: [
      { name: 'prep', consumes: ['seed'], produces: ['receipt'] },
      {
        name: 'delegate',
        calls: 'child-flow',
        inputs: {
          target: { path: 'payload.target', from: 'receipt' },
          config: { path: 'payload.trainConfig', from: 'receipt' },
        },
        produces: ['out'],
      },
    ],
    outputs: ['out'],
  });

  assert.deepEqual(
    Object.keys(defPathFirst.steps[1]!.callsInputs!.target as object),
    ['from', 'path'],
  );
  assert.equal(hashDef(defFromFirst), hashDef(defPathFirst));
  // `receipt` is consumed via projection, so lintDef emits no dead-end warning for it.
  const lint = lintDef(defFromFirst);
  assert.deepEqual(lint.errors, []);
  assert.ok(!lint.warnings.some((w) => w.includes('receipt')));

  // Invalid projection shapes fail closed at parseDef.
  for (const badBinding of [
    { from: 'receipt', path: 'payload.target', extra: true },
    { from: 'receipt' },
    { path: 'payload.target' },
    { from: 'receipt', path: 'payload.__proto__.target' },
    { from: 'receipt', path: 'payload.constructor' },
    { from: 'receipt', path: 'payload.prototype.x' },
    { from: 'receipt', path: '.payload' },
    { from: 'receipt', path: 'payload..target' },
    { from: 'missing-stem', path: 'payload.target' },
  ]) {
    assert.throws(() => parseDef({
      name: 'bad-proj',
      inputs: [{ name: 'seed' }],
      steps: [
        { name: 'prep', consumes: ['seed'], produces: ['receipt'] },
        {
          name: 'delegate',
          calls: 'child-flow',
          inputs: { target: badBinding },
          produces: ['out'],
        },
      ],
    }), DefError);
  }

  // Programmatically constructed WorkflowDef with invalid projection is caught by validateDef.
  const programmatic = buildDef({
    name: 'prog-proj',
    inputs: [{ name: 'seed' }],
    steps: [{
      name: 'delegate',
      calls: 'child-flow',
      inputs: { target: { from: 'seed', path: 'payload.target' } },
      produces: ['out'],
    }],
  });
  programmatic.steps[0]!.callsInputs = {
    target: { from: 'seed', path: 'payload.__proto__' },
  };
  const errs = validateDef(programmatic);
  assert.ok(errs.some((e) => e.includes('__proto__')));
});
