/**
 * Operations v2 L06 (Q2b) Local CLI Compatibility & ops-evidence/v1 test suite.
 *
 * Proves:
 *  - Positive real bin/owenloop.mjs CLI flow (open-claim stale restamp, rejected
 *    artifact unavailability, exact-once rejection reason delivery, 5-reject
 *    judgment stall + retry recovery, terminal merge, scratch cleanup)
 *  - 2x sequential clean-state repeatability
 *  - Opt-in OWENLOOP_Q2_EVIDENCE_OUT (default writes zero extra files)
 *  - All 10 negative controls (NC1-NC10)
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  assertExactOnceReason,
  assertLocalBoundary,
  JOURNEY_SOURCE_KIND,
  mapJourneyToOpsEvidence,
  OPS_EVIDENCE_COVERAGES,
  OPS_EVIDENCE_METRIC_ID_RE,
  OPS_EVIDENCE_SCHEMA,
  OPS_EVIDENCE_VERDICTS,
  VALUE_UNIT_RE,
} from './q2-evidence-adapter.ts';
import type {
  JourneyReason,
  JourneyV1,
  OpsEvidenceAssertion,
  OpsEvidenceMetric,
  OpsEvidenceV1,
} from './q2-evidence-adapter.ts';
import {
  cleanupScratchDir,
  EGRESS_GUARD_URL,
  runQ2CompatHarness,
  runRawCli,
} from './q2-compat-harness.ts';

interface OrderOweShape {
  path: string;
  version: number;
  judgmentRejects: number;
  reasons: JourneyReason[];
  previousValue?: Record<string, unknown>;
}

interface OrderShape {
  step: string;
  owes: OrderOweShape[];
}

interface StatusDebtShape {
  path: string;
  stalled: boolean;
  kind?: string;
}

interface StatusShape {
  debts: StatusDebtShape[];
}

function makeValidJourney(overrides: Partial<JourneyV1> = {}): JourneyV1 {
  return {
    executionId: 'q2-unit-exec-1',
    idempotencyKey: 'q2-unit-idem-1',
    sourceKind: JOURNEY_SOURCE_KIND,
    workflow: 'delivery.yaml',
    rejectedPath: 'pr',
    reasonText: 'tests missing',
    expectedVersion: 2,
    deliveredReasons: [
      {
        at: 1700000000000,
        action: 'reject',
        kind: 'judgment',
        by: 'reviewer',
        text: 'tests missing',
        fromVersion: 1,
      },
    ],
    downstreamStates: [
      {
        step: 'reviewer',
        blockedOn: ['pr'],
        eligible: false,
        observedArtifactAcceptance: 'rejected',
      },
      {
        step: 'merger',
        blockedOn: ['verdict'],
        eligible: false,
      },
    ],
    openClaimOrder: { step: 'builder', owes: [{ path: 'pr', version: 2, reasons: [] }] },
    stalledAtRejects: 5,
    retryReason: 'apply clean harness guidance',
    retentionDays: 30,
    boundary: 'local-cli',
    assertions: [
      {
        assertionId: 'q2.synthetic',
        kind: 'cli-compat',
        verdict: 'pass',
        detail: { summary: 'Synthetic valid assertion' },
      },
    ],
    metrics: [
      {
        metricId: 'q2.stalled_reject_count',
        version: 1,
        coverage: 'observed',
        valueInt: 5,
        valueUnit: 'count',
      },
    ],
    ...overrides,
  };
}

const RECEIPT_ALLOWED_KEYS = [
  'schema',
  'sourceKind',
  'executionId',
  'idempotencyKey',
  'verdict',
  'coverage',
  'assertions',
  'metrics',
  'retentionDays',
] as const;
const ASSERTION_ALLOWED_KEYS = ['assertionId', 'kind', 'verdict', 'detail'] as const;
const OBSERVED_METRIC_ALLOWED_KEYS = [
  'metricId',
  'version',
  'coverage',
  'valueInt',
  'valueUnit',
] as const;

function assertKeysEqual(obj: object, expectedKeys: readonly string[], label: string): void {
  const actual = Object.getOwnPropertyNames(obj).sort();
  const expected = [...expectedKeys].sort();
  assert.deepEqual(actual, expected, `${label} keys mismatch`);
}

function assertPositiveHubOpsEvidenceContract(evidence: OpsEvidenceV1): void {
  assertKeysEqual(evidence, RECEIPT_ALLOWED_KEYS, 'receipt');
  assert.equal(evidence.schema, OPS_EVIDENCE_SCHEMA);
  assert.equal(evidence.sourceKind, JOURNEY_SOURCE_KIND);
  assert.ok(OPS_EVIDENCE_VERDICTS.includes(evidence.verdict));
  assert.equal(evidence.verdict, 'pass');
  assert.ok(OPS_EVIDENCE_COVERAGES.includes(evidence.coverage));
  assert.equal(evidence.coverage, 'observed');
  assert.ok(
    Number.isInteger(evidence.retentionDays) &&
      evidence.retentionDays >= 1 &&
      evidence.retentionDays <= 365,
  );

  assert.equal(evidence.assertions.length, 5);
  const seenAssertionIds = new Set<string>();
  for (const assertion of evidence.assertions) {
    assertKeysEqual(assertion, ASSERTION_ALLOWED_KEYS, `assertion(${assertion.assertionId})`);
    assert.equal(assertion.assertionId.trim(), assertion.assertionId);
    assert.ok(assertion.assertionId.length >= 1 && assertion.assertionId.length <= 128);
    assert.equal(seenAssertionIds.has(assertion.assertionId), false);
    seenAssertionIds.add(assertion.assertionId);
    assert.equal(assertion.kind, 'cli-compat');
    assert.ok(assertion.kind.length >= 1 && assertion.kind.length <= 64);
    assert.ok(OPS_EVIDENCE_VERDICTS.includes(assertion.verdict));
    assert.equal(assertion.verdict, 'pass');
    assert.ok(
      typeof assertion.detail === 'object' &&
        assertion.detail !== null &&
        !Array.isArray(assertion.detail),
    );
    assert.equal(assertion.detail['boundary'], 'local-cli');
    assert.equal(assertion.detail['workflow'], 'delivery.yaml');
    assert.equal(typeof assertion.detail['summary'], 'string');
    assert.ok((assertion.detail['summary'] as string).length > 0);
  }

  assert.equal(evidence.metrics.length, 3);
  for (const metric of evidence.metrics) {
    assertKeysEqual(metric, OBSERVED_METRIC_ALLOWED_KEYS, `metric(${metric.metricId})`);
    assert.ok(OPS_EVIDENCE_METRIC_ID_RE.test(metric.metricId));
    assert.equal(metric.version, 1);
    assert.ok(Number.isSafeInteger(metric.version) && metric.version >= 1);
    assert.ok(OPS_EVIDENCE_COVERAGES.includes(metric.coverage));
    assert.equal(metric.coverage, 'observed');
    assert.ok(typeof metric.valueInt === 'number' && Number.isSafeInteger(metric.valueInt));
    assert.ok(VALUE_UNIT_RE.test(metric.valueUnit));
  }

  const serialized = JSON.stringify(evidence);
  assert.ok(new TextEncoder().encode(serialized).byteLength <= 65_536);
  assert.deepEqual(JSON.parse(serialized), evidence);
}

test('Q2 positive end-to-end CLI flow proves open-claim restamp, unavailable rejected pr, exact-once reason, 5-reject stall+retry, and terminal merge', async () => {
  const result = await runQ2CompatHarness();

  assertPositiveHubOpsEvidenceContract(result.evidence);

  const openClaim = result.openClaimSnapshot as unknown as OrderShape;
  const staleOwe = openClaim.owes.find((o) => o.path === 'pr');
  assert.ok(staleOwe);
  assert.equal(staleOwe.version, 2);
  assert.deepEqual(staleOwe.reasons, []);

  const nextClaim = result.nextClaimOrder as unknown as OrderShape;
  assert.equal(nextClaim.step, 'builder');
  const nextOwe = nextClaim.owes.find((o) => o.path === 'pr');
  assert.ok(nextOwe);
  assert.equal(nextOwe.version, 2);
  assert.equal(nextOwe.judgmentRejects, 1);
  assert.deepEqual(nextOwe.previousValue, { url: 'pr/1' });
  const exactOnce = assertExactOnceReason({
    expectedText: 'tests missing on pr/1',
    expectedVersion: 2,
    reasons: nextOwe.reasons,
  });
  assert.equal(exactOnce.ok, true);
  assert.equal(exactOnce.expectedFromVersion, 1);

  const stallStatus = result.stallSnapshot as unknown as StatusShape;
  const stalledPr = stallStatus.debts.find((d) => d.path === 'pr');
  assert.ok(stalledPr);
  assert.equal(stalledPr.stalled, true);
  assert.equal(stalledPr.kind, 'judgment');

  const retryClaim = result.retryOrder as unknown as OrderShape;
  const retryOwe = retryClaim.owes.find((o) => o.path === 'pr');
  assert.ok(retryOwe);
  assert.equal(retryOwe.judgmentRejects, 0);
  const trailing = retryOwe.reasons.at(-1);
  assert.ok(trailing);
  assert.equal(trailing.action, 'retry');
  assert.equal(trailing.kind, 'structural');

  assert.equal(result.cleanupRemoved, true);
  assert.equal(existsSync(result.scratchDir), false);
});

test('Q2 2x clean-state repeatability succeeds independently in distinct scratch dirs with zero leftovers', async () => {
  const r1 = await runQ2CompatHarness();
  const r2 = await runQ2CompatHarness();

  assert.equal(r1.evidence.verdict, 'pass');
  assert.equal(r2.evidence.verdict, 'pass');
  assert.notEqual(r1.scratchDir, r2.scratchDir);
  assert.notEqual(r1.evidence.executionId, r2.evidence.executionId);
  assert.equal(r1.cleanupRemoved, true);
  assert.equal(r2.cleanupRemoved, true);
  assert.equal(existsSync(r1.scratchDir), false);
  assert.equal(existsSync(r2.scratchDir), false);
});

test('Q2 OWENLOOP_Q2_EVIDENCE_OUT is strictly opt-in (default writes zero extra files; opt-in writes valid ops-evidence/v1 JSON)', () => {
  const probeDir = mkdtempSync(join(tmpdir(), 'owenloop-q2-optin-'));
  const realProbeDir = realpathSync(probeDir);
  const harnessModuleUrl = new URL('./q2-compat-harness.ts', import.meta.url).href;
  const runHarnessScript = [
    `import { runQ2CompatHarness } from ${JSON.stringify(harnessModuleUrl)};`,
    'const result = await runQ2CompatHarness();',
    'process.stdout.write(JSON.stringify({ evidence: result.evidence, cleanupRemoved: result.cleanupRemoved, scratchDir: result.scratchDir }));',
  ].join('\n');

  try {
    // 1. Default case: OWENLOOP_Q2_EVIDENCE_OUT unset, no evidenceOutPath option,
    //    isolated cwd + TMPDIR pointing at realProbeDir. Must write zero extra files.
    const defaultEnv: NodeJS.ProcessEnv = {
      ...process.env,
      TMPDIR: realProbeDir,
      TEMP: realProbeDir,
      TMP: realProbeDir,
    };
    delete defaultEnv['OWENLOOP_Q2_EVIDENCE_OUT'];

    const defaultProc = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', runHarnessScript],
      { cwd: realProbeDir, env: defaultEnv, encoding: 'utf8' },
    );
    if (defaultProc.error) throw defaultProc.error;
    assert.equal(defaultProc.status, 0, `default harness child failed:\n${defaultProc.stderr}`);

    const defaultSummary = JSON.parse(defaultProc.stdout) as {
      evidence: OpsEvidenceV1;
      cleanupRemoved: boolean;
      scratchDir: string;
    };
    assert.equal(defaultSummary.evidence.verdict, 'pass');
    assert.equal(defaultSummary.cleanupRemoved, true);
    assert.ok(
      defaultSummary.scratchDir.startsWith(realProbeDir),
      `expected scratchDir under isolated TMPDIR ${realProbeDir}, got ${defaultSummary.scratchDir}`,
    );
    assert.equal(existsSync(defaultSummary.scratchDir), false);
    assert.deepEqual(
      readdirSync(realProbeDir),
      [],
      'default run must leave zero scratch dirs and zero extra files in cwd/TMPDIR',
    );

    // 2. Opt-in case: OWENLOOP_Q2_EVIDENCE_OUT set in child env, NO evidenceOutPath option.
    const outPath = join(realProbeDir, 'evidence.json');
    const optInEnv: NodeJS.ProcessEnv = {
      ...defaultEnv,
      OWENLOOP_Q2_EVIDENCE_OUT: outPath,
    };

    const optInProc = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', runHarnessScript],
      { cwd: realProbeDir, env: optInEnv, encoding: 'utf8' },
    );
    if (optInProc.error) throw optInProc.error;
    assert.equal(optInProc.status, 0, `opt-in harness child failed:\n${optInProc.stderr}`);

    const optInSummary = JSON.parse(optInProc.stdout) as {
      evidence: OpsEvidenceV1;
      cleanupRemoved: boolean;
      scratchDir: string;
    };
    assert.equal(optInSummary.evidence.verdict, 'pass');
    assert.equal(optInSummary.cleanupRemoved, true);
    assert.equal(existsSync(optInSummary.scratchDir), false);
    assert.equal(existsSync(outPath), true);
    assert.deepEqual(readdirSync(realProbeDir), ['evidence.json']);

    const parsed = JSON.parse(readFileSync(outPath, 'utf8')) as OpsEvidenceV1;
    assertPositiveHubOpsEvidenceContract(parsed);
    assert.deepEqual(parsed, optInSummary.evidence);
  } finally {
    assert.equal(cleanupScratchDir(realProbeDir), true);
  }
});

test('NC1 (missing reason): assertExactOnceReason rejects empty reasons thread', () => {
  assert.throws(
    () =>
      assertExactOnceReason({
        expectedText: 'fix tests',
        expectedVersion: 2,
        reasons: [],
      }),
    /missing/i,
  );
});

test('NC2 (stale reason): assertExactOnceReason rejects prior-version and unversioned rejection reasons', () => {
  assert.throws(
    () =>
      assertExactOnceReason({
        expectedText: 'fix tests',
        expectedVersion: 2,
        reasons: [
          {
            at: 1700000000000,
            action: 'reject',
            kind: 'judgment',
            by: 'reviewer',
            text: 'fix tests',
            fromVersion: 0,
          },
        ],
      }),
    /stale/i,
  );

  assert.throws(
    () =>
      assertExactOnceReason({
        expectedText: 'fix tests',
        expectedVersion: 2,
        reasons: [
          {
            at: 1700000000000,
            action: 'reject',
            kind: 'judgment',
            by: 'reviewer',
            text: 'fix tests',
          },
        ],
      }),
    /stale/i,
  );
});

test('NC3 (duplicate reason): assertExactOnceReason rejects duplicate rejection entries', () => {
  assert.throws(
    () =>
      assertExactOnceReason({
        expectedText: 'fix tests',
        expectedVersion: 2,
        reasons: [
          {
            at: 1700000000000,
            action: 'reject',
            kind: 'judgment',
            by: 'reviewer',
            text: 'fix tests',
            fromVersion: 1,
          },
          {
            at: 1700000000001,
            action: 'reject',
            kind: 'judgment',
            by: 'reviewer',
            text: 'fix tests',
            fromVersion: 1,
          },
        ],
      }),
    /duplicate/i,
  );
});

test('NC4 (mutated reason): assertExactOnceReason rejects altered rejection reason text', () => {
  assert.throws(
    () =>
      assertExactOnceReason({
        expectedText: 'fix tests',
        expectedVersion: 2,
        reasons: [
          {
            at: 1700000000000,
            action: 'reject',
            kind: 'judgment',
            by: 'reviewer',
            text: 'mutated reason text',
            fromVersion: 1,
          },
        ],
      }),
    /mutated/i,
  );
});

test('NC5 (CLI reject missing --text): real bin/owenloop.mjs exits 1 with missing required option: --text', () => {
  const scratchDir = mkdtempSync(join(tmpdir(), 'owenloop-q2-nc5-'));
  const dbPath = join(scratchDir, 'state.db');
  try {
    const createRes = runRawCli(dbPath, [
      'create',
      'delivery',
      '--provide',
      `proposal=${JSON.stringify({ text: 'nc5 probe' })}`,
    ]);
    assert.equal(createRes.status, 0, createRes.stderr);
    const wf = (JSON.parse(createRes.stdout) as { workflow: string }).workflow;

    const plannerTickRes = runRawCli(dbPath, ['tick', wf]);
    assert.equal(plannerTickRes.status, 0, plannerTickRes.stderr);
    const plannerTick = JSON.parse(plannerTickRes.stdout) as {
      orders: Array<{ run: string; step: string }>;
    };
    const planner = plannerTick.orders.find((o) => o.step === 'planner');
    assert.ok(planner);
    assert.equal(
      runRawCli(dbPath, ['green', wf, planner.run, 'plan', '--value', JSON.stringify({ plan: 'v1' })])
        .status,
      0,
    );
    assert.equal(runRawCli(dbPath, ['close', wf, planner.run]).status, 0);

    const builderTickRes = runRawCli(dbPath, ['tick', wf]);
    assert.equal(builderTickRes.status, 0, builderTickRes.stderr);
    const builderTick = JSON.parse(builderTickRes.stdout) as {
      orders: Array<{ run: string; step: string }>;
    };
    const builder = builderTick.orders.find((o) => o.step === 'builder');
    assert.ok(builder);
    assert.equal(
      runRawCli(dbPath, ['green', wf, builder.run, 'pr', '--value', JSON.stringify({ url: 'pr/1' })])
        .status,
      0,
    );
    assert.equal(runRawCli(dbPath, ['close', wf, builder.run]).status, 0);

    const rejectMissingText = runRawCli(dbPath, ['reject', wf, 'pr', '--by', 'reviewer']);
    assert.equal(rejectMissingText.status, 1);
    assert.match(rejectMissingText.stderr, /missing required option: --text/);
  } finally {
    assert.equal(cleanupScratchDir(scratchDir), true);
  }
});

test('NC6 (downstream leak): mapJourneyToOpsEvidence rejects eligible or green-observing downstream consumer while rejected', () => {
  assert.throws(
    () =>
      mapJourneyToOpsEvidence(
        makeValidJourney({
          downstreamStates: [
            {
              step: 'reviewer',
              blockedOn: ['pr'],
              eligible: true,
              observedArtifactAcceptance: 'rejected',
            },
          ],
        }),
      ),
    /downstream|leak/i,
  );

  assert.throws(
    () =>
      mapJourneyToOpsEvidence(
        makeValidJourney({
          downstreamStates: [
            {
              step: 'reviewer',
              blockedOn: ['pr'],
              eligible: false,
              observedArtifactAcceptance: 'green',
            },
          ],
        }),
      ),
    /downstream|leak/i,
  );
});

test('NC7 (missing/invalid valueUnit and out-of-range retentionDays): adapter enforces VALUE_UNIT_RE and retentionDays 1..365', () => {
  assert.equal(VALUE_UNIT_RE.test('ms'), true);
  assert.equal(VALUE_UNIT_RE.test('count'), true);
  assert.equal(VALUE_UNIT_RE.test(''), false);
  assert.equal(VALUE_UNIT_RE.test('bad unit'), false);
  assert.equal(VALUE_UNIT_RE.test('a'.repeat(33)), false);

  for (const badUnit of ['', 'bad unit', 'a'.repeat(33)]) {
    assert.throws(
      () =>
        mapJourneyToOpsEvidence(
          makeValidJourney({
            metrics: [
              {
                metricId: 'q2.bad_unit',
                version: 1,
                coverage: 'observed',
                valueInt: 1,
                valueUnit: badUnit,
              },
            ],
          }),
        ),
      /valueUnit/i,
    );
  }

  for (const badDays of [0, 366, 1.5, -1]) {
    assert.throws(
      () => mapJourneyToOpsEvidence(makeValidJourney({ retentionDays: badDays })),
      /retentionDays/i,
    );
  }

  for (const badVersion of [String(1), 0, -1, 1.5]) {
    assert.throws(
      () =>
        mapJourneyToOpsEvidence(
          makeValidJourney({
            metrics: [
              {
                metricId: 'q2.bad_version',
                version: badVersion as unknown as number,
                coverage: 'observed',
                valueInt: 1,
                valueUnit: 'count',
              },
            ],
          }),
        ),
      /version/i,
    );
  }

  const legacyCoverage = ['local-cli', 'delivery.yaml'].join(':');
  for (const badCoverage of [legacyCoverage, 'partial', '']) {
    assert.throws(
      () =>
        mapJourneyToOpsEvidence(
          makeValidJourney({
            metrics: [
              {
                metricId: 'q2.bad_coverage',
                version: 1,
                coverage: badCoverage as unknown as 'observed',
                valueInt: 1,
                valueUnit: 'count',
              },
            ],
          }),
        ),
      /coverage/i,
    );
  }

  const protoPollutedDetail = JSON.parse('{"__proto__":{"polluted":true}}') as Record<
    string,
    unknown
  >;
  const symbolKeyDetail = { [Symbol('bad')]: 1 } as unknown as Record<string, unknown>;
  for (const badDetail of [
    'string-detail',
    ['array-detail'],
    null,
    { constructor: 'bad' },
    protoPollutedDetail,
    symbolKeyDetail,
    { nested: undefined },
  ]) {
    assert.throws(
      () =>
        mapJourneyToOpsEvidence(
          makeValidJourney({
            assertions: [
              {
                assertionId: 'q2.bad_detail',
                kind: 'cli-compat',
                verdict: 'pass',
                detail: badDetail as unknown as Record<string, unknown>,
              },
            ],
          }),
        ),
      /detail|plain object|undefined/i,
    );
  }

  assert.throws(
    () =>
      mapJourneyToOpsEvidence(
        makeValidJourney({
          assertions: [
            { assertionId: 'q2.dup', kind: 'cli-compat', verdict: 'pass' },
            { assertionId: 'q2.dup', kind: 'cli-compat', verdict: 'pass' },
          ],
        }),
      ),
    /duplicate/i,
  );

  assert.throws(
    () =>
      mapJourneyToOpsEvidence(
        makeValidJourney({
          assertions: [
            {
              assertionId: 'q2.extra_key',
              kind: 'cli-compat',
              verdict: 'pass',
              extra: true,
            } as unknown as OpsEvidenceAssertion,
          ],
        }),
      ),
    /unexpected key/i,
  );

  assert.throws(
    () =>
      mapJourneyToOpsEvidence(
        makeValidJourney({
          metrics: [
            {
              metricId: 'q2.extra_key',
              version: 1,
              coverage: 'observed',
              valueInt: 1,
              valueUnit: 'count',
              extra: true,
            } as unknown as OpsEvidenceMetric,
          ],
        }),
      ),
    /unexpected key/i,
  );

  assert.throws(
    () =>
      mapJourneyToOpsEvidence(
        makeValidJourney({
          metrics: [
            {
              metricId: 'q2.observed_null',
              version: 1,
              coverage: 'observed',
              valueInt: null as unknown as number,
              valueUnit: 'count',
            },
          ],
        }),
      ),
    /valueInt/i,
  );

  assert.throws(
    () =>
      mapJourneyToOpsEvidence(
        makeValidJourney({
          metrics: [
            {
              metricId: 'q2.observed_with_reason',
              version: 1,
              coverage: 'observed',
              valueInt: 1,
              valueUnit: 'count',
              missingReason: 'not allowed',
            } as unknown as OpsEvidenceMetric,
          ],
        }),
      ),
    /missingReason/i,
  );

  assert.throws(
    () =>
      mapJourneyToOpsEvidence(
        makeValidJourney({
          metrics: [
            {
              metricId: 'q2.missing_with_value',
              version: 1,
              coverage: 'missing',
              valueInt: 5 as unknown as null,
              valueUnit: 'count',
              missingReason: 'not collected',
            },
          ],
        }),
      ),
    /valueInt/i,
  );

  for (const badMetricId of ['InvalidUpper', 'bad:colon', '']) {
    assert.throws(
      () =>
        mapJourneyToOpsEvidence(
          makeValidJourney({
            metrics: [
              {
                metricId: badMetricId,
                version: 1,
                coverage: 'observed',
                valueInt: 1,
                valueUnit: 'count',
              },
            ],
          }),
        ),
      /metricId/i,
    );
  }

  assert.throws(
    () =>
      mapJourneyToOpsEvidence(
        makeValidJourney({
          assertions: [
            {
              assertionId: 'q2.bad_verdict',
              kind: 'cli-compat',
              verdict: 'passed' as unknown as 'pass',
            },
          ],
        }),
      ),
    /verdict/i,
  );

  assert.throws(
    () =>
      mapJourneyToOpsEvidence(
        makeValidJourney({
          assertions: Array.from({ length: 33 }, (_, i) => ({
            assertionId: `q2.a-${i}`,
            kind: 'cli-compat',
            verdict: 'pass' as const,
          })),
        }),
      ),
    /assertions/i,
  );

  assert.throws(
    () =>
      mapJourneyToOpsEvidence(
        makeValidJourney({
          metrics: Array.from({ length: 65 }, (_, i) => ({
            metricId: `q2.m_${i}`,
            version: 1,
            coverage: 'observed' as const,
            valueInt: i,
            valueUnit: 'count',
          })),
        }),
      ),
    /metrics/i,
  );

  assert.throws(
    () =>
      mapJourneyToOpsEvidence(
        makeValidJourney({
          assertions: [
            {
              assertionId: 'q2.oversized',
              kind: 'cli-compat',
              verdict: 'pass',
              detail: { blob: 'x'.repeat(70_000) },
            },
          ],
        }),
      ),
    /65536|exceeds maximum/i,
  );

  const missingReceipt = mapJourneyToOpsEvidence(
    makeValidJourney({
      assertions: [
        {
          assertionId: 'q2.descriptor_stamp',
          kind: 'cli-compat',
          verdict: 'pass',
          detail: { summary: 'stamped', boundary: 'hosted-trpc', workflow: 'other.yaml' },
        },
      ],
      metrics: [
        {
          metricId: 'q2.optional_metric',
          version: 1,
          coverage: 'missing',
          valueUnit: 'count',
          missingReason: 'not collected',
        },
      ],
    }),
  );
  assert.equal(missingReceipt.coverage, 'missing');
  assert.equal(missingReceipt.metrics[0]?.valueInt, null);
  assert.deepEqual(missingReceipt.metrics[0], {
    metricId: 'q2.optional_metric',
    version: 1,
    coverage: 'missing',
    valueInt: null,
    valueUnit: 'count',
    missingReason: 'not collected',
  });
  assert.deepEqual(missingReceipt.assertions[0]?.detail, {
    summary: 'stamped',
    boundary: 'local-cli',
    workflow: 'delivery.yaml',
  });
  assert.deepEqual(JSON.parse(JSON.stringify(missingReceipt)), missingReceipt);

  const notApplicableReceipt = mapJourneyToOpsEvidence(
    makeValidJourney({
      metrics: [
        {
          metricId: 'q2.na_metric',
          version: 1,
          coverage: 'not_applicable',
          valueUnit: 'count',
        },
      ],
    }),
  );
  assert.equal(notApplicableReceipt.coverage, 'not_applicable');
  assert.equal(notApplicableReceipt.metrics[0]?.valueInt, null);
  assert.equal('missingReason' in (notApplicableReceipt.metrics[0] ?? {}), false);
  assert.deepEqual(JSON.parse(JSON.stringify(notApplicableReceipt)), notApplicableReceipt);
});

test('NC8 (boundary overclaim): assertLocalBoundary and mapJourneyToOpsEvidence reject hosted/tRPC claims', () => {
  assert.throws(() => assertLocalBoundary('hosted-trpc'), /local-cli|boundary|hosted/i);
  assert.throws(() => assertLocalBoundary('/api/reject_artifact'), /local-cli|boundary|hosted/i);
  assert.throws(
    () => mapJourneyToOpsEvidence(makeValidJourney({ boundary: 'hosted-trpc' })),
    /local-cli|boundary|hosted/i,
  );
});

test('NC9 (live egress probe): --import test/q2-egress-guard.mjs blocks fetch/http/https/net/tls/dgram/dns/dns.promises while keeping node:sqlite operational', () => {
  const probeScript = [
    "import assert from 'node:assert/strict';",
    "import http from 'node:http';",
    "import https from 'node:https';",
    "import net from 'node:net';",
    "import tls from 'node:tls';",
    "import dgram from 'node:dgram';",
    "import dns from 'node:dns';",
    "import dnsPromises from 'node:dns/promises';",
    "import { DatabaseSync } from 'node:sqlite';",
    "await assert.rejects(() => globalThis.fetch('http://127.0.0.1:1'), (err) => err?.code === 'Q2_EGRESS_BLOCKED');",
    "assert.throws(() => http.request('http://127.0.0.1:1'), (err) => err?.code === 'Q2_EGRESS_BLOCKED');",
    "assert.throws(() => https.request('https://127.0.0.1:1'), (err) => err?.code === 'Q2_EGRESS_BLOCKED');",
    "assert.throws(() => net.connect(1, '127.0.0.1'), (err) => err?.code === 'Q2_EGRESS_BLOCKED');",
    "assert.throws(() => tls.connect(1, '127.0.0.1'), (err) => err?.code === 'Q2_EGRESS_BLOCKED');",
    "assert.throws(() => dgram.createSocket('udp4'), (err) => err?.code === 'Q2_EGRESS_BLOCKED');",
    "assert.throws(() => dns.lookup('a.test', () => {}), (err) => err?.code === 'Q2_EGRESS_BLOCKED');",
    "await assert.rejects(() => dns.promises.lookup('a.test'), (err) => err?.code === 'Q2_EGRESS_BLOCKED');",
    "await assert.rejects(() => dnsPromises.lookup('a.test'), (err) => err?.code === 'Q2_EGRESS_BLOCKED');",
    "const db = new DatabaseSync(':memory:');",
    "db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');",
    'db.close();',
  ].join('\n');

  const res = spawnSync(
    process.execPath,
    ['--import', EGRESS_GUARD_URL, '--input-type=module', '-e', probeScript],
    { encoding: 'utf8' },
  );
  if (res.error) throw res.error;
  assert.equal(res.status, 0, `egress probe failed (status ${res.status}):\n${res.stderr}`);
});

test('NC10 (failure-path cleanup): try/finally chmod u+w + rmSync reclaims read-only scratch entries on injected failure', async () => {
  let capturedScratchDir = '';

  await assert.rejects(
    () =>
      runQ2CompatHarness({
        onBeforeCleanup(dir) {
          capturedScratchDir = dir;
          const roSub = join(dir, 'ro-sub');
          mkdirSync(roSub);
          const lockedFile = join(roSub, 'locked.txt');
          writeFileSync(lockedFile, 'locked', 'utf8');
          chmodSync(lockedFile, 0o444);
          chmodSync(roSub, 0o555);
          throw new Error('injected failure');
        },
      }),
    /injected failure/,
  );

  assert.ok(capturedScratchDir.length > 0, 'onBeforeCleanup must capture scratchDir');
  assert.equal(
    existsSync(capturedScratchDir),
    false,
    `scratch dir with read-only entries must be removed on failure: ${capturedScratchDir}`,
  );
});
