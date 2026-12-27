/**
 * Pure journey.v1 -> ops-evidence/v1 adapter and boundary/reason guards for
 * Operations v2 L06 (Q2b) local CLI compatibility verification.
 *
 * Strictly pure TypeScript: zero fs, net, child_process, or process I/O.
 */

export const VALUE_UNIT_RE = /^[a-zA-Z0-9_%./-]{1,32}$/;
export const OPS_EVIDENCE_SCHEMA = 'ops-evidence/v1' as const;
export const JOURNEY_SOURCE_KIND = 'journey.v1' as const;
export const EGRESS_BLOCKED_CODE = 'Q2_EGRESS_BLOCKED' as const;

export const OPS_EVIDENCE_COVERAGES = ['observed', 'missing', 'not_applicable'] as const;
export type OpsEvidenceCoverage = (typeof OPS_EVIDENCE_COVERAGES)[number];

export const OPS_EVIDENCE_VERDICTS = ['pass', 'fail', 'inconclusive', 'skipped'] as const;
export type OpsEvidenceVerdict = (typeof OPS_EVIDENCE_VERDICTS)[number];

// Mirrors @owenloop/shared ops-evidence/v1 (owenloop-service@61d3b229).
export const OPS_EVIDENCE_METRIC_ID_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/;

const MAX_ASSERTIONS = 32;
const MAX_METRICS = 64;
const MAX_RECEIPT_BYTES = 65_536;
const MAX_ID_LENGTH = 128;
const MAX_KIND_LENGTH = 64;
const MAX_MISSING_REASON_LENGTH = 256;
const MAX_DETAIL_DEPTH = 16;

const COVERAGE_SET: ReadonlySet<string> = new Set(OPS_EVIDENCE_COVERAGES);
const VERDICT_SET: ReadonlySet<string> = new Set(OPS_EVIDENCE_VERDICTS);
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const ASSERTION_KEYS: ReadonlySet<string> = new Set(['assertionId', 'kind', 'verdict', 'detail']);
const METRIC_KEYS: ReadonlySet<string> = new Set([
  'metricId',
  'version',
  'coverage',
  'valueInt',
  'valueUnit',
  'missingReason',
]);
const textEncoder = new TextEncoder();

export interface JourneyReason {
  at?: number;
  action: string;
  kind?: string;
  by?: string;
  text: string;
  fromVersion?: number;
  requested?: string;
}

export interface JourneyDownstreamState {
  step: string;
  blockedOn: readonly string[];
  eligible: boolean;
  observedArtifactAcceptance?: string;
}

export interface OpsEvidenceAssertion {
  assertionId: string;
  kind: string;
  verdict: OpsEvidenceVerdict;
  detail?: Record<string, unknown>;
}

export type OpsEvidenceMetric =
  | {
      metricId: string;
      version: number;
      coverage: 'observed';
      valueInt: number;
      valueUnit: string;
    }
  | {
      metricId: string;
      version: number;
      coverage: 'missing' | 'not_applicable';
      valueInt?: null;
      valueUnit: string;
      missingReason?: string;
    };

export interface JourneyV1 {
  executionId: string;
  idempotencyKey: string;
  sourceKind: typeof JOURNEY_SOURCE_KIND;
  workflow: string;
  rejectedPath: string;
  reasonText: string;
  expectedVersion: number;
  deliveredReasons: readonly JourneyReason[];
  downstreamStates: readonly JourneyDownstreamState[];
  openClaimOrder: Record<string, unknown>;
  stalledAtRejects: number;
  retryReason: string;
  retentionDays: number;
  boundary: string;
  assertions: readonly OpsEvidenceAssertion[];
  metrics: readonly OpsEvidenceMetric[];
}

export interface OpsEvidenceV1 {
  schema: typeof OPS_EVIDENCE_SCHEMA;
  sourceKind: typeof JOURNEY_SOURCE_KIND;
  executionId: string;
  idempotencyKey: string;
  verdict: OpsEvidenceVerdict;
  coverage: OpsEvidenceCoverage;
  assertions: readonly OpsEvidenceAssertion[];
  metrics: readonly OpsEvidenceMetric[];
  retentionDays: number;
}

export interface ExactOnceInput {
  expectedText: string;
  expectedVersion: number;
  reasons: readonly JourneyReason[];
}

export interface ExactOnceResult {
  ok: true;
  reason: JourneyReason;
  expectedFromVersion: number;
  expectedVersion: number;
}

export interface LocalBoundaryCheck {
  ok: true;
  boundary: 'local-cli';
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function assertNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Invalid ${label}: expected non-empty string`);
  }
  return value;
}

function assertTrimmedString(value: unknown, label: string, maxLen: number): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.trim() !== value ||
    value.length > maxLen
  ) {
    throw new Error(
      `Invalid ${label}: expected trimmed string of length 1..${maxLen}, got ${String(value)}`,
    );
  }
  if (hasControlChars(value)) {
    throw new Error(`Invalid ${label}: control characters are not allowed`);
  }
  return value;
}

function assertPositiveSafeInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid ${label}: expected positive safe integer, got ${String(value)}`);
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) {
    return false;
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    return false;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      return false;
    }
  }
  return true;
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  if (!isPlainObject(obj)) {
    throw new Error(`Invalid ${label}: expected plain object`);
  }
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`Invalid ${label}: unexpected key '${key}'`);
    }
  }
}

function assertJsonPlainValue(value: unknown, label: string, depth: number): unknown {
  if (depth > MAX_DETAIL_DEPTH) {
    throw new Error(`Invalid ${label}: nesting depth exceeds maximum of ${MAX_DETAIL_DEPTH}`);
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`Invalid ${label}: non-finite number is not JSON-safe`);
    }
    return value;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i += 1) {
      if (!(i in value)) {
        throw new Error(`Invalid ${label}[${i}]: sparse array entries are not allowed`);
      }
      out.push(assertJsonPlainValue(value[i], `${label}[${i}]`, depth + 1));
    }
    return out;
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.getOwnPropertyNames(value)) {
      const entry = value[key];
      if (entry === undefined) {
        throw new Error(`Invalid ${label}.${key}: undefined values are not JSON-safe`);
      }
      out[key] = assertJsonPlainValue(entry, `${label}.${key}`, depth + 1);
    }
    return out;
  }
  throw new Error(`Invalid ${label}: expected JSON-safe plain value`);
}

function assertJsonPlainDetail(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new Error(`Invalid ${label}: expected plain object`);
  }
  return assertJsonPlainValue(value, label, 0) as Record<string, unknown>;
}

function deriveReceiptVerdict(assertions: readonly OpsEvidenceAssertion[]): OpsEvidenceVerdict {
  if (assertions.some((a) => a.verdict === 'fail')) return 'fail';
  if (assertions.some((a) => a.verdict === 'inconclusive')) return 'inconclusive';
  if (assertions.every((a) => a.verdict === 'skipped')) return 'skipped';
  return 'pass';
}

function deriveReceiptCoverage(metrics: readonly OpsEvidenceMetric[]): OpsEvidenceCoverage {
  if (metrics.every((m) => m.coverage === 'observed')) return 'observed';
  if (metrics.every((m) => m.coverage === 'not_applicable')) return 'not_applicable';
  if (metrics.some((m) => m.coverage === 'missing')) return 'missing';
  return 'observed';
}

/**
 * Enforces the Q2 local-only CLI compatibility boundary.
 * Hosted/tRPC readback claims (e.g. 'hosted-trpc', '/api/reject_artifact') are
 * explicitly out of Q2 scope and must be refused.
 */
export function assertLocalBoundary(boundary: string): LocalBoundaryCheck {
  if (boundary !== 'local-cli') {
    throw new Error(
      `Local boundary violation: Q2 compatibility evidence requires boundary 'local-cli', got '${boundary}' (hosted/tRPC readback is out of Q2 scope)`,
    );
  }
  return { ok: true, boundary: 'local-cli' };
}

/**
 * Verifies exact-once delivery of the expected judgment rejection reason for
 * `expectedVersion` (originating at `fromVersion === expectedVersion - 1`).
 * Distinguishes missing, stale, duplicate, and mutated reasons.
 */
export function assertExactOnceReason(input: ExactOnceInput): ExactOnceResult {
  assertNonEmptyString(input.expectedText, 'expectedText');
  if (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 2) {
    throw new Error(
      `Invalid expectedVersion: expected integer >= 2, got ${String(input.expectedVersion)}`,
    );
  }

  const expectedFromVersion = input.expectedVersion - 1;
  const rejects = input.reasons.filter((r) => r.action === 'reject');

  if (rejects.length === 0) {
    throw new Error(
      `Missing rejection reason: expected 1 reject entry at fromVersion ${expectedFromVersion}, found 0`,
    );
  }

  const atExpectedFromVersion = rejects.filter((r) => r.fromVersion === expectedFromVersion);
  if (atExpectedFromVersion.length === 0) {
    const observed = rejects.map((r) => String(r.fromVersion ?? 'undefined')).join(', ');
    throw new Error(
      `Stale rejection reason: expected reject entry at fromVersion ${expectedFromVersion}, observed fromVersion(s) [${observed}]`,
    );
  }

  const withExpectedText = rejects.filter((r) => r.text === input.expectedText);
  if (atExpectedFromVersion.length > 1 || withExpectedText.length > 1) {
    throw new Error(
      `Duplicate rejection reason: found ${atExpectedFromVersion.length} reject entries at fromVersion ${expectedFromVersion} and ${withExpectedText.length} entries matching expectedText`,
    );
  }

  const matched = atExpectedFromVersion[0];
  if (matched === undefined) {
    throw new Error(
      `Missing rejection reason: expected 1 reject entry at fromVersion ${expectedFromVersion}`,
    );
  }

  if (matched.text !== input.expectedText) {
    throw new Error(
      `Mutated rejection reason: expected '${input.expectedText}' at fromVersion ${expectedFromVersion}, got '${matched.text}'`,
    );
  }

  return {
    ok: true,
    reason: matched,
    expectedFromVersion,
    expectedVersion: input.expectedVersion,
  };
}

/**
 * Verifies that no downstream consumer became eligible or observed a green
 * artifact while `rejectedPath` was in the rejected state.
 */
export function assertNoDownstreamLeak(
  rejectedPath: string,
  downstreamStates: readonly JourneyDownstreamState[],
): void {
  assertNonEmptyString(rejectedPath, 'rejectedPath');
  if (downstreamStates.length === 0) {
    throw new Error(
      `Downstream leak check failed: expected at least one downstream state for '${rejectedPath}'`,
    );
  }

  let hasBlockedConsumer = false;
  for (const state of downstreamStates) {
    assertNonEmptyString(state.step, 'downstreamStates[].step');
    if (state.eligible) {
      throw new Error(
        `Downstream leak detected: step '${state.step}' became eligible while '${rejectedPath}' is rejected`,
      );
    }
    if (state.observedArtifactAcceptance === 'green') {
      throw new Error(
        `Downstream leak detected: step '${state.step}' observed green acceptance while '${rejectedPath}' is rejected`,
      );
    }
    const blocksOnRejected = state.blockedOn.includes(rejectedPath);
    if (blocksOnRejected) {
      hasBlockedConsumer = true;
    }
    if (state.step === 'reviewer' && !blocksOnRejected) {
      throw new Error(
        `Downstream leak detected: direct consumer 'reviewer' is not blocked on rejected artifact '${rejectedPath}'`,
      );
    }
  }

  if (!hasBlockedConsumer) {
    throw new Error(
      `Downstream leak detected: no downstream consumer reported being blocked on rejected artifact '${rejectedPath}'`,
    );
  }
}

/**
 * Maps a validated local-CLI `JourneyV1` observation into authoritative
 * `ops-evidence/v1` output.
 */
export function mapJourneyToOpsEvidence(journey: JourneyV1): OpsEvidenceV1 {
  if (journey.sourceKind !== JOURNEY_SOURCE_KIND) {
    throw new Error(
      `Invalid sourceKind: expected '${JOURNEY_SOURCE_KIND}', got '${String(journey.sourceKind)}'`,
    );
  }

  const executionId = assertTrimmedString(journey.executionId, 'executionId', MAX_ID_LENGTH);
  const idempotencyKey = assertTrimmedString(
    journey.idempotencyKey,
    'idempotencyKey',
    MAX_ID_LENGTH,
  );
  const workflow = assertTrimmedString(journey.workflow, 'workflow', MAX_ID_LENGTH);
  const rejectedPath = assertTrimmedString(journey.rejectedPath, 'rejectedPath', MAX_ID_LENGTH);
  assertTrimmedString(journey.retryReason, 'retryReason', MAX_MISSING_REASON_LENGTH);

  const boundaryCheck = assertLocalBoundary(journey.boundary);

  if (
    !Number.isInteger(journey.retentionDays) ||
    journey.retentionDays < 1 ||
    journey.retentionDays > 365
  ) {
    throw new Error(
      `Invalid retentionDays: expected integer in 1..365, got ${String(journey.retentionDays)}`,
    );
  }

  assertPositiveSafeInt(journey.stalledAtRejects, 'stalledAtRejects');

  assertExactOnceReason({
    expectedText: journey.reasonText,
    expectedVersion: journey.expectedVersion,
    reasons: journey.deliveredReasons,
  });

  assertNoDownstreamLeak(rejectedPath, journey.downstreamStates);

  if (!Array.isArray(journey.assertions) || journey.assertions.length === 0) {
    throw new Error('Invalid assertions: expected at least one assertion');
  }
  if (journey.assertions.length > MAX_ASSERTIONS) {
    throw new Error(`Invalid assertions: exceeds maximum of ${MAX_ASSERTIONS}`);
  }
  const seenAssertionIds = new Set<string>();
  const assertions: OpsEvidenceAssertion[] = journey.assertions.map((a, idx) => {
    const raw: unknown = a;
    if (!isPlainObject(raw)) {
      throw new Error(`Invalid assertions[${idx}]: expected plain object`);
    }
    assertAllowedKeys(raw, ASSERTION_KEYS, `assertions[${idx}]`);

    const assertionId = assertTrimmedString(
      raw['assertionId'],
      `assertions[${idx}].assertionId`,
      MAX_ID_LENGTH,
    );
    if (seenAssertionIds.has(assertionId)) {
      throw new Error(
        `Invalid assertions[${idx}].assertionId: duplicate assertionId '${assertionId}'`,
      );
    }
    seenAssertionIds.add(assertionId);

    const kind = assertTrimmedString(raw['kind'], `assertions[${idx}].kind`, MAX_KIND_LENGTH);
    const verdictRaw = raw['verdict'];
    if (typeof verdictRaw !== 'string' || !VERDICT_SET.has(verdictRaw)) {
      throw new Error(
        `Invalid assertions[${idx}].verdict: expected one of ${OPS_EVIDENCE_VERDICTS.join(', ')}, got ${String(verdictRaw)}`,
      );
    }
    const validatedDetail =
      raw['detail'] !== undefined
        ? assertJsonPlainDetail(raw['detail'], `assertions[${idx}].detail`)
        : undefined;

    return {
      assertionId,
      kind,
      verdict: verdictRaw as OpsEvidenceVerdict,
      detail: {
        ...(validatedDetail ?? {}),
        boundary: boundaryCheck.boundary,
        workflow,
      },
    };
  });

  if (!Array.isArray(journey.metrics) || journey.metrics.length === 0) {
    throw new Error('Invalid metrics: expected at least one metric');
  }
  if (journey.metrics.length > MAX_METRICS) {
    throw new Error(`Invalid metrics: exceeds maximum of ${MAX_METRICS}`);
  }
  const metrics: OpsEvidenceMetric[] = journey.metrics.map((m, idx) => {
    const raw: unknown = m;
    if (!isPlainObject(raw)) {
      throw new Error(`Invalid metrics[${idx}]: expected plain object`);
    }
    assertAllowedKeys(raw, METRIC_KEYS, `metrics[${idx}]`);

    const metricId = assertTrimmedString(
      raw['metricId'],
      `metrics[${idx}].metricId`,
      MAX_ID_LENGTH,
    );
    if (!OPS_EVIDENCE_METRIC_ID_RE.test(metricId)) {
      throw new Error(
        `Invalid metrics[${idx}].metricId: '${metricId}' does not match ${OPS_EVIDENCE_METRIC_ID_RE.source}`,
      );
    }
    const version = assertPositiveSafeInt(raw['version'], `metrics[${idx}].version`);
    const coverageRaw = raw['coverage'];
    if (typeof coverageRaw !== 'string' || !COVERAGE_SET.has(coverageRaw)) {
      throw new Error(
        `Invalid metrics[${idx}].coverage: expected one of ${OPS_EVIDENCE_COVERAGES.join(', ')}, got ${String(coverageRaw)}`,
      );
    }
    const valueUnitRaw = raw['valueUnit'];
    if (typeof valueUnitRaw !== 'string' || !VALUE_UNIT_RE.test(valueUnitRaw)) {
      throw new Error(
        `Invalid metrics[${idx}].valueUnit: '${String(valueUnitRaw)}' does not match ${VALUE_UNIT_RE.source}`,
      );
    }

    const valueIntRaw = raw['valueInt'];
    if (coverageRaw === 'observed') {
      if (typeof valueIntRaw !== 'number' || !Number.isSafeInteger(valueIntRaw)) {
        throw new Error(
          `Invalid metrics[${idx}].valueInt: expected safe integer, got ${String(valueIntRaw)}`,
        );
      }
      if ('missingReason' in raw && raw['missingReason'] !== undefined) {
        throw new Error(
          `Invalid metrics[${idx}].missingReason: must not be set when coverage is 'observed'`,
        );
      }
      return {
        metricId,
        version,
        coverage: 'observed',
        valueInt: valueIntRaw,
        valueUnit: valueUnitRaw,
      };
    }

    if (valueIntRaw !== undefined && valueIntRaw !== null) {
      throw new Error(
        `Invalid metrics[${idx}].valueInt: must be null or omitted for coverage '${coverageRaw}', got ${String(valueIntRaw)}`,
      );
    }
    const missingReason =
      raw['missingReason'] !== undefined
        ? assertTrimmedString(
            raw['missingReason'],
            `metrics[${idx}].missingReason`,
            MAX_MISSING_REASON_LENGTH,
          )
        : undefined;
    return {
      metricId,
      version,
      coverage: coverageRaw as 'missing' | 'not_applicable',
      valueInt: null,
      valueUnit: valueUnitRaw,
      ...(missingReason !== undefined ? { missingReason } : {}),
    };
  });

  const verdict = deriveReceiptVerdict(assertions);
  const coverage = deriveReceiptCoverage(metrics);

  const receipt: OpsEvidenceV1 = {
    schema: OPS_EVIDENCE_SCHEMA,
    sourceKind: JOURNEY_SOURCE_KIND,
    executionId,
    idempotencyKey,
    verdict,
    coverage,
    assertions,
    metrics,
    retentionDays: journey.retentionDays,
  };

  const receiptBytes = textEncoder.encode(JSON.stringify(receipt)).byteLength;
  if (receiptBytes > MAX_RECEIPT_BYTES) {
    throw new Error(
      `Invalid ops-evidence receipt: serialized size ${receiptBytes} exceeds maximum of ${MAX_RECEIPT_BYTES} bytes`,
    );
  }

  return receipt;
}
