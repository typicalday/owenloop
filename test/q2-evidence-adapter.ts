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

export interface JourneyAssertion {
  id: string;
  description: string;
  passed: boolean;
  detail?: string;
}

export interface JourneyMetric {
  metricId: string;
  version: string;
  coverage: string;
  valueInt: number;
  valueUnit: string;
}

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
  assertions: readonly JourneyAssertion[];
  metrics: readonly JourneyMetric[];
}

export interface OpsEvidenceMetric {
  metricId: string;
  version: string;
  coverage: string;
  valueInt: number;
  valueUnit: string;
}

export interface OpsEvidenceV1 {
  schema: typeof OPS_EVIDENCE_SCHEMA;
  sourceKind: typeof JOURNEY_SOURCE_KIND;
  executionId: string;
  idempotencyKey: string;
  verdict: 'pass' | 'fail';
  coverage: string;
  assertions: readonly JourneyAssertion[];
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

function assertNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Invalid ${label}: expected non-empty string`);
  }
  return value;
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

  const executionId = assertNonEmptyString(journey.executionId, 'executionId');
  const idempotencyKey = assertNonEmptyString(journey.idempotencyKey, 'idempotencyKey');
  const workflow = assertNonEmptyString(journey.workflow, 'workflow');
  const rejectedPath = assertNonEmptyString(journey.rejectedPath, 'rejectedPath');
  assertNonEmptyString(journey.retryReason, 'retryReason');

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

  if (!Number.isInteger(journey.stalledAtRejects) || journey.stalledAtRejects < 1) {
    throw new Error(
      `Invalid stalledAtRejects: expected positive integer, got ${String(journey.stalledAtRejects)}`,
    );
  }

  assertExactOnceReason({
    expectedText: journey.reasonText,
    expectedVersion: journey.expectedVersion,
    reasons: journey.deliveredReasons,
  });

  assertNoDownstreamLeak(rejectedPath, journey.downstreamStates);

  if (journey.assertions.length === 0) {
    throw new Error('Invalid assertions: expected at least one assertion');
  }
  const assertions: JourneyAssertion[] = journey.assertions.map((a, idx) => {
    assertNonEmptyString(a.id, `assertions[${idx}].id`);
    assertNonEmptyString(a.description, `assertions[${idx}].description`);
    if (typeof a.passed !== 'boolean') {
      throw new Error(`Invalid assertions[${idx}].passed: expected boolean`);
    }
    return {
      id: a.id,
      description: a.description,
      passed: a.passed,
      ...(a.detail !== undefined ? { detail: a.detail } : {}),
    };
  });

  if (journey.metrics.length === 0) {
    throw new Error('Invalid metrics: expected at least one metric');
  }
  const metrics: OpsEvidenceMetric[] = journey.metrics.map((m, idx) => {
    assertNonEmptyString(m.metricId, `metrics[${idx}].metricId`);
    assertNonEmptyString(m.version, `metrics[${idx}].version`);
    assertNonEmptyString(m.coverage, `metrics[${idx}].coverage`);
    if (!Number.isSafeInteger(m.valueInt)) {
      throw new Error(
        `Invalid metrics[${idx}].valueInt: expected safe integer, got ${String(m.valueInt)}`,
      );
    }
    if (typeof m.valueUnit !== 'string' || !VALUE_UNIT_RE.test(m.valueUnit)) {
      throw new Error(
        `Invalid metrics[${idx}].valueUnit: '${String(m.valueUnit)}' does not match ${VALUE_UNIT_RE.source}`,
      );
    }
    return {
      metricId: m.metricId,
      version: m.version,
      coverage: m.coverage,
      valueInt: m.valueInt,
      valueUnit: m.valueUnit,
    };
  });

  const verdict: 'pass' | 'fail' = assertions.every((a) => a.passed) ? 'pass' : 'fail';

  return {
    schema: OPS_EVIDENCE_SCHEMA,
    sourceKind: JOURNEY_SOURCE_KIND,
    executionId,
    idempotencyKey,
    verdict,
    coverage: `${boundaryCheck.boundary}:${workflow}`,
    assertions,
    metrics,
    retentionDays: journey.retentionDays,
  };
}
