/**
 * Crew-roster shape, exact-first lookup, and candidate-selection tests.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  capabilityNamePart,
  EFFORT_LADDER,
  resolveCapabilityCandidates,
  RosterError,
  selectCandidate,
  validateRoster,
  type Roster,
} from '../src/agent/capability-model.ts';

test('capabilityNamePart splits on the first separator only', () => {
  assert.equal(capabilityNamePart('wise:deep'), 'wise');
  assert.equal(capabilityNamePart('wise:deep:extra'), 'wise');
  assert.equal(capabilityNamePart('wise'), 'wise');
  assert.equal(capabilityNamePart(''), '');
});

const ROSTER: Roster = {
  'wise:deep': [{ harness: 'first', model: 'fable', effort: 'xhigh' }],
  'build:deep': [{ harness: 'first', model: 'opus', effort: 'xhigh' }],
  wise: [{ harness: 'first', model: 'opus', effort: 'high' }],
  build: [{ harness: 'first', model: 'sonnet', effort: 'high' }],
};

test('an exact compound roster row wins and names the key that matched', () => {
  assert.deepEqual(resolveCapabilityCandidates(ROSTER, ['wise:deep']), {
    capability: 'wise:deep',
    match: 'exact',
    candidates: [{ harness: 'first', model: 'fable', effort: 'xhigh' }],
  });
});

test('a compound with no exact row falls back to its bare roster row', () => {
  assert.deepEqual(resolveCapabilityCandidates(ROSTER, ['wise:express']), {
    capability: 'wise',
    match: 'bare',
    candidates: [{ harness: 'first', model: 'opus', effort: 'high' }],
  });
});

test('an exact row on a later capability beats a bare row on an earlier one', () => {
  const got = resolveCapabilityCandidates(ROSTER, ['build:express', 'wise:deep']);
  assert.equal(got?.capability, 'wise:deep');
  assert.equal(got?.match, 'exact');
});

test('a bare capability that hits its own row reports exact, never bare', () => {
  assert.equal(resolveCapabilityCandidates(ROSTER, ['wise'])?.match, 'exact');
});

test('no roster row resolves to undefined', () => {
  assert.equal(resolveCapabilityCandidates(ROSTER, ['paint:deep']), undefined);
  assert.equal(resolveCapabilityCandidates({}, []), undefined);
});

test('lookup accepts own prototype-colliding rows and ignores inherited ones', () => {
  const roster = Object.create(null) as Record<string, readonly { harness: string; model: string; effort: string }[]>;
  roster['__proto__'] = [{ harness: 'proto', model: 'proto-model', effort: 'high' }];
  roster['constructor'] = [{ harness: 'constructor', model: 'constructor-model', effort: 'high' }];
  roster['toString'] = [{ harness: 'stringify', model: 'stringify-model', effort: 'high' }];

  for (const capability of ['__proto__', 'constructor', 'toString']) {
    assert.equal(resolveCapabilityCandidates(roster, [capability])?.capability, capability);
  }
  assert.equal(resolveCapabilityCandidates({}, ['constructor']), undefined);
  assert.equal(resolveCapabilityCandidates({}, ['toString']), undefined);
});

test('validateRoster rejects old and malformed candidate shapes', () => {
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ['empty capability', { '': [{ harness: 'h', model: 'm', effort: 'high' }] }, /may not be empty/u],
    ['old object row', { wise: { model: 'm', effort: 'high' } }, /non-empty array.*harness/u],
    ['empty array', { wise: [] }, /non-empty array/u],
    ['missing harness', { wise: [{ model: 'm', effort: 'high' }] }, /\[0\]\.harness/u],
    ['missing model', { wise: [{ harness: 'h', effort: 'high' }] }, /\[0\]\.model/u],
    ['missing effort', { wise: [{ harness: 'h', model: 'm' }] }, /\[0\]\.effort/u],
    ['unknown key', { wise: [{ harness: 'h', model: 'm', effort: 'high', extra: true }] }, /unknown key/u],
    ['off ladder effort', { wise: [{ harness: 'h', model: 'm', effort: 'higher' }] }, /one of/u],
  ];
  for (const [label, roster, expected] of cases) {
    assert.throws(() => validateRoster(roster), RosterError, label);
    assert.throws(() => validateRoster(roster), expected, label);
  }
});

test('validateRoster accepts every ladder effort and does not judge model ids', () => {
  for (const effort of EFFORT_LADDER) {
    validateRoster({ wise: [{ harness: 'future-harness', model: 'future-model', effort }] });
  }
});

test('selectCandidate uses the first available candidate in roster order', () => {
  const candidates = [
    { harness: 'first', model: 'm1', effort: 'high' },
    { harness: 'second', model: 'm2', effort: 'high' },
  ] as const;
  assert.deepEqual(selectCandidate(candidates, undefined, (id) => id === 'first'), {
    kind: 'selected',
    candidate: candidates[0],
  });
  assert.deepEqual(selectCandidate(candidates, undefined, (id) => id === 'second'), {
    kind: 'selected',
    candidate: candidates[1],
  });
});

test('selectCandidate applies step harness policy before availability', () => {
  const candidates = [
    { harness: 'first', model: 'm1', effort: 'high' },
    { harness: 'second', model: 'm2', effort: 'high' },
  ] as const;
  assert.deepEqual(selectCandidate(candidates, 'second', () => true), {
    kind: 'selected',
    candidate: candidates[1],
  });
  assert.deepEqual(selectCandidate(candidates, 'third', () => true), {
    kind: 'harness-policy',
    offered: ['first', 'second'],
  });
  assert.deepEqual(selectCandidate(candidates, 'second', () => false), {
    kind: 'none-available',
    offered: ['second'],
  });
});

test('resolveCapabilityCandidates follows 4-tier specificity: exact > bare > longest trailing-* prefix > *', () => {
  const tiered: Roster = {
    '*': [{ harness: 'wild', model: 'wild-m', effort: 'medium' }],
    'pstack.*': [{ harness: 'short-prefix', model: 'sp-m', effort: 'high' }],
    'pstack.build:*': [{ harness: 'long-prefix', model: 'lp-m', effort: 'high' }],
    'pstack.build': [{ harness: 'bare', model: 'bare-m', effort: 'high' }],
    'pstack.build:deep': [{ harness: 'exact', model: 'exact-m', effort: 'xhigh' }],
    'review:*': [{ harness: 'review-prefix', model: 'rp-m', effort: 'high' }],
  };

  assert.equal(resolveCapabilityCandidates(tiered, ['pstack.build:deep'])?.match, 'exact');
  assert.equal(resolveCapabilityCandidates(tiered, ['pstack.build:deep'])?.capability, 'pstack.build:deep');

  assert.equal(resolveCapabilityCandidates(tiered, ['pstack.build:express'])?.match, 'bare');
  assert.equal(resolveCapabilityCandidates(tiered, ['pstack.build:express'])?.capability, 'pstack.build');

  assert.equal(resolveCapabilityCandidates(tiered, ['review:deep'])?.match, 'prefix');
  assert.equal(resolveCapabilityCandidates(tiered, ['review:deep'])?.capability, 'review:*');

  assert.equal(resolveCapabilityCandidates(tiered, ['pstack.plan:deep'])?.match, 'prefix');
  assert.equal(resolveCapabilityCandidates(tiered, ['pstack.plan:deep'])?.capability, 'pstack.*');

  const prefixOnly: Roster = {
    '*': [{ harness: 'wild', model: 'wild-m', effort: 'medium' }],
    'pstack.*': [{ harness: 'short', model: 's', effort: 'high' }],
    'pstack.build:*': [{ harness: 'long', model: 'l', effort: 'high' }],
  };
  assert.equal(resolveCapabilityCandidates(prefixOnly, ['pstack.build:express'])?.capability, 'pstack.build:*');
  assert.equal(resolveCapabilityCandidates(prefixOnly, ['pstack.build:express'])?.match, 'prefix');

  assert.equal(resolveCapabilityCandidates(tiered, ['unrelated:deep'])?.match, 'wildcard');
  assert.equal(resolveCapabilityCandidates(tiered, ['unrelated:deep'])?.capability, '*');
  assert.equal(resolveCapabilityCandidates(tiered, []), undefined);
});

test('validateRoster accepts * and trailing-* prefixes and rejects invalid wildcards/regex', () => {
  validateRoster({
    '*': [{ harness: 'h', model: 'm', effort: 'high' }],
    'build:*': [{ harness: 'h', model: 'm', effort: 'high' }],
    'pstack.*': [{ harness: 'h', model: 'm', effort: 'high' }],
  });

  for (const badKey of ['**', '*build', 'build:*:deep', 'build?', 'build[a-z]', 'build(a|b)']) {
    assert.throws(
      () => validateRoster({ [badKey]: [{ harness: 'h', model: 'm', effort: 'high' }] }),
      RosterError,
      badKey,
    );
  }
});
