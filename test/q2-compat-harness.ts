/**
 * Real `bin/owenloop.mjs` subprocess CLI compatibility harness for Operations v2
 * L06 (Q2b).
 *
 * Drives `examples/workflows/delivery.yaml` against disposable `os.tmpdir()`
 * SQLite scratch storage with `--import test/q2-egress-guard.mjs` and scrubbed
 * child env, proving open-claim stale restamp, rejected artifact unavailability,
 * exact-once rejection reason delivery, 5-reject judgment stall + retry recovery,
 * terminal merge completion, and `try/finally` recursive chmod+rmSync cleanup.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  assertExactOnceReason,
  JOURNEY_SOURCE_KIND,
  mapJourneyToOpsEvidence,
} from './q2-evidence-adapter.ts';
import type {
  JourneyDownstreamState,
  JourneyReason,
  JourneyV1,
  OpsEvidenceAssertion,
  OpsEvidenceMetric,
  OpsEvidenceV1,
} from './q2-evidence-adapter.ts';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
export const BIN_PATH = join(REPO_ROOT, 'bin', 'owenloop.mjs');
export const DEFS_DIR = join(REPO_ROOT, 'examples', 'workflows');
export const EGRESS_GUARD_URL = pathToFileURL(
  join(REPO_ROOT, 'test', 'q2-egress-guard.mjs'),
).href;

export const SCRUBBED_ENV_KEYS = [
  'OWENLOOP_HUB',
  'OWENLOOP_START_GATE',
  'OWENLOOP_DB',
  'OWENLOOP_DEFS',
  'OWENLOOP_Q2_EVIDENCE_OUT',
] as const;

export interface RawCliResult {
  status: number;
  stdout: string;
  stderr: string;
}

export interface HarnessRunResult {
  evidence: OpsEvidenceV1;
  openClaimSnapshot: Record<string, unknown>;
  nextClaimOrder: Record<string, unknown>;
  stallSnapshot: Record<string, unknown>;
  retryOrder: Record<string, unknown>;
  scratchDir: string;
  cleanupRemoved: boolean;
}

export interface Q2HarnessOptions {
  evidenceOutPath?: string;
  retentionDays?: number;
  reasonText?: string;
  retryReason?: string;
  onBeforeCleanup?: (scratchDir: string) => void;
}

interface CliOwe {
  path: string;
  version: number;
  judgmentRejects: number;
  schemaRejects: number;
  reasons: JourneyReason[];
  previousValue?: Record<string, unknown>;
  acceptance?: unknown;
}

interface CliOrder extends Record<string, unknown> {
  run: string;
  workflow: string;
  step: string;
  owes: CliOwe[];
}

interface CliTickResult {
  orders: CliOrder[];
}

interface CliDebt {
  path: string;
  stalled: boolean;
  kind?: string;
}

interface CliBlockedEntry {
  step: string;
  blockedOn: string[];
}

interface CliStatusResult extends Record<string, unknown> {
  done: boolean;
  debts: CliDebt[];
  eligible: Array<{ step: string } | string>;
  blocked: CliBlockedEntry[];
}

interface CliArtifactRow {
  path: string;
  acceptance: string;
  version: number;
  judgmentRejects: number;
  terminal?: boolean;
}

interface CliRunRow {
  run: string;
  step: string;
  outcome: string;
}

function buildScrubbedChildEnv(): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const key of SCRUBBED_ENV_KEYS) {
    delete childEnv[key];
  }
  return childEnv;
}

/**
 * Invokes real `bin/owenloop.mjs` in a child Node process with `--import`
 * egress guard and scrubbed ambient `OWENLOOP_*` environment variables.
 */
export function runRawCli(dbPath: string, args: readonly string[]): RawCliResult {
  const res = spawnSync(
    process.execPath,
    ['--import', EGRESS_GUARD_URL, BIN_PATH, ...args, '--db', dbPath, '--defs', DEFS_DIR],
    {
      encoding: 'utf8',
      env: buildScrubbedChildEnv(),
    },
  );
  if (res.error) {
    throw res.error;
  }
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

function runCliJson<T>(dbPath: string, args: readonly string[]): T {
  const res = runRawCli(dbPath, args);
  if (res.status !== 0) {
    throw new Error(
      `owenloop ${args.join(' ')} exited ${res.status}: ${res.stderr.trim() || res.stdout.trim()}`,
    );
  }
  const trimmed = res.stdout.trim();
  if (trimmed.length === 0) {
    throw new Error(`owenloop ${args.join(' ')} produced empty stdout`);
  }
  return JSON.parse(trimmed) as T;
}

function makeWritableRecursive(targetPath: string): void {
  const stat = lstatSync(targetPath);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    chmodSync(targetPath, 0o700);
    for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
      makeWritableRecursive(join(targetPath, entry.name));
    }
    return;
  }
  chmodSync(targetPath, 0o600);
}

/**
 * Recursively restores owner write/execute permissions on read-only scratch
 * directories/files and removes `dir`, returning `true` iff `dir` no longer
 * exists on disk.
 */
export function cleanupScratchDir(dir: string): boolean {
  if (!existsSync(dir)) return true;
  makeWritableRecursive(dir);
  rmSync(dir, { recursive: true, force: true });
  return !existsSync(dir);
}

function requireOrderFor(tick: CliTickResult, step: string): CliOrder {
  const found = tick.orders.find((o) => o.step === step);
  assert.ok(
    found,
    `expected order for '${step}', got [${tick.orders.map((o) => o.step).join(', ')}]`,
  );
  return found;
}

function requireOwe(order: CliOrder, path: string): CliOwe {
  const found = order.owes.find((o) => o.path === path);
  assert.ok(
    found,
    `expected owed path '${path}' on step '${order.step}', got [${order.owes.map((o) => o.path).join(', ')}]`,
  );
  return found;
}

function requireArtifact(artifacts: readonly CliArtifactRow[], path: string): CliArtifactRow {
  const found = artifacts.find((a) => a.path === path);
  assert.ok(found, `expected artifact '${path}' in show output`);
  return found;
}

function eligibleStepNames(status: CliStatusResult): string[] {
  return status.eligible.map((item) => (typeof item === 'string' ? item : item.step));
}

/**
 * Executes the full Q2b local CLI compatibility journey against real
 * `bin/owenloop.mjs` and `examples/workflows/delivery.yaml` in an isolated
 * `os.tmpdir()` scratch SQLite database, always reclaiming scratch storage in
 * `try/finally`.
 */
export async function runQ2CompatHarness(
  options: Q2HarnessOptions = {},
): Promise<HarnessRunResult> {
  const startMs = Date.now();
  const reasonText = options.reasonText ?? 'tests missing on pr/1';
  const retryReason = options.retryReason ?? 'apply clean harness guidance after stall';
  const retentionDays = options.retentionDays ?? 30;

  const scratchDir = mkdtempSync(join(tmpdir(), 'owenloop-q2-compat-'));
  const dbPath = join(scratchDir, 'state.db');

  let cleanupRemoved = false;
  let evidence: OpsEvidenceV1;
  let openClaimSnapshot: Record<string, unknown>;
  let nextClaimOrder: Record<string, unknown>;
  let stallSnapshot: Record<string, unknown>;
  let retryOrder: Record<string, unknown>;

  try {
    // 1. Create delivery workflow with seeded proposal input.
    const created = runCliJson<{ workflow: string }>(dbPath, [
      'create',
      'delivery',
      '--provide',
      `proposal=${JSON.stringify({ text: 'q2 compat probe' })}`,
    ]);
    const wf = created.workflow;
    assert.ok(typeof wf === 'string' && wf.length > 0, 'create must return workflow id');

    // 2. Run planner -> green plan -> close planner.
    const plannerOrder = requireOrderFor(runCliJson<CliTickResult>(dbPath, ['tick', wf]), 'planner');
    const planGreen = runCliJson<{ outcome: string }>(dbPath, [
      'green',
      wf,
      plannerOrder.run,
      'plan',
      '--value',
      JSON.stringify({ plan: 'v1' }),
    ]);
    assert.equal(planGreen.outcome, 'green');
    runCliJson<{ ok: boolean }>(dbPath, ['close', wf, plannerOrder.run]);

    // 3. Claim builder (b1), verify initial owe state, green pr, and keep b1 OPEN.
    const b1 = requireOrderFor(runCliJson<CliTickResult>(dbPath, ['tick', wf]), 'builder');
    const b1PrOwe = requireOwe(b1, 'pr');
    assert.equal(b1PrOwe.version, 1);
    assert.equal(b1PrOwe.reasons.length, 0);

    const pr1Green = runCliJson<{ outcome: string }>(dbPath, [
      'green',
      wf,
      b1.run,
      'pr',
      '--value',
      JSON.stringify({ url: 'pr/1' }),
    ]);
    assert.equal(pr1Green.outcome, 'green');

    // 4. Reviewer rejects pr while b1 remains open, then closes no_work.
    const r1 = requireOrderFor(runCliJson<CliTickResult>(dbPath, ['tick', wf]), 'reviewer');
    const rej1 = runCliJson<{ ok: boolean; action: string; path: string }>(dbPath, [
      'reject',
      wf,
      'pr',
      '--by',
      'reviewer',
      '--text',
      reasonText,
    ]);
    assert.equal(rej1.ok, true);
    assert.equal(rej1.action, 'reject');
    assert.equal(rej1.path, 'pr');
    runCliJson<{ ok: boolean }>(dbPath, ['close', wf, r1.run, '--outcome', 'no_work']);

    // 5. Open-claim stale restamp and rejected unavailability checks.
    const openRuns = runCliJson<CliRunRow[]>(dbPath, ['runs', wf, '--open']);
    const openB1 = openRuns.find((row) => row.run === b1.run);
    assert.ok(openB1, 'b1 run must remain open across green + reject');
    assert.equal(openB1.outcome, 'open');
    assert.equal(openB1.step, 'builder');

    const b1OrderAfterReject = runCliJson<CliOrder>(dbPath, ['order', wf, b1.run]);
    openClaimSnapshot = b1OrderAfterReject;
    const stalePrOwe = requireOwe(b1OrderAfterReject, 'pr');
    assert.equal(stalePrOwe.version, 2, 'open claim owe target must be restamped to version 2');
    assert.deepEqual(
      stalePrOwe.reasons,
      [],
      'stale open claim must still have empty reasons until closed and re-claimed',
    );

    const showRejected = runCliJson<CliArtifactRow[]>(dbPath, ['show', wf]);
    const rejectedPr = requireArtifact(showRejected, 'pr');
    assert.equal(rejectedPr.acceptance, 'rejected');
    assert.equal(rejectedPr.judgmentRejects, 1);
    assert.equal(rejectedPr.version, 1);

    const statusRejected = runCliJson<CliStatusResult>(dbPath, ['status', wf]);
    const prDebt = statusRejected.debts.find((d) => d.path === 'pr');
    assert.ok(prDebt, 'status.debts must include rejected pr');
    assert.equal(prDebt.stalled, false);

    const reviewerBlocked = statusRejected.blocked.find((b) => b.step === 'reviewer');
    assert.ok(reviewerBlocked, 'reviewer must be blocked while pr is rejected');
    assert.ok(reviewerBlocked.blockedOn.includes('pr'), 'reviewer must be blockedOn pr');

    const mergerBlocked = statusRejected.blocked.find((b) => b.step === 'merger');
    assert.ok(mergerBlocked, 'merger must be blocked while verdict is unmet');
    assert.ok(mergerBlocked.blockedOn.includes('verdict'), 'merger must be blockedOn verdict');

    const eligibleWhileRejected = eligibleStepNames(statusRejected);
    assert.ok(!eligibleWhileRejected.includes('reviewer'), 'reviewer must not be eligible while pr is rejected');
    assert.ok(!eligibleWhileRejected.includes('merger'), 'merger must not be eligible while pr is rejected');

    const tickWhileOpen = runCliJson<CliTickResult>(dbPath, ['tick', wf]);
    assert.equal(
      tickWhileOpen.orders.length,
      0,
      `tick while b1 is open must emit zero orders, got [${tickWhileOpen.orders.map((o) => o.step).join(', ')}]`,
    );

    const downstreamStates: JourneyDownstreamState[] = [
      {
        step: 'reviewer',
        blockedOn: [...reviewerBlocked.blockedOn],
        eligible: eligibleWhileRejected.includes('reviewer'),
        observedArtifactAcceptance: rejectedPr.acceptance,
      },
      {
        step: 'merger',
        blockedOn: [...mergerBlocked.blockedOn],
        eligible: eligibleWhileRejected.includes('merger'),
      },
    ];

    // 6. Close b1, tick to obtain next builder claim (b2), verify exact-once reason delivery.
    runCliJson<{ ok: boolean }>(dbPath, ['close', wf, b1.run, '--outcome', 'ok']);
    const b2 = requireOrderFor(runCliJson<CliTickResult>(dbPath, ['tick', wf]), 'builder');
    nextClaimOrder = b2;
    assert.equal(b2.step, 'builder');
    const b2PrOwe = requireOwe(b2, 'pr');
    assert.equal(b2PrOwe.version, 2);
    assert.equal(b2PrOwe.judgmentRejects, 1);
    assert.deepEqual(b2PrOwe.previousValue, { url: 'pr/1' });
    assertExactOnceReason({
      expectedText: reasonText,
      expectedVersion: 2,
      reasons: b2PrOwe.reasons,
    });

    // 7. Drive attempts 2..5 to trigger 5-reject judgment stall (builder.maxAttempts: 5).
    let currentBuilderRun = b2.run;
    for (let attempt = 2; attempt <= 5; attempt++) {
      if (attempt > 2) {
        const nextBuilder = requireOrderFor(runCliJson<CliTickResult>(dbPath, ['tick', wf]), 'builder');
        currentBuilderRun = nextBuilder.run;
      }
      runCliJson<{ outcome: string }>(dbPath, [
        'green',
        wf,
        currentBuilderRun,
        'pr',
        '--value',
        JSON.stringify({ url: `pr/${attempt}` }),
      ]);
      runCliJson<{ ok: boolean }>(dbPath, ['close', wf, currentBuilderRun]);

      const rev = requireOrderFor(runCliJson<CliTickResult>(dbPath, ['tick', wf]), 'reviewer');
      runCliJson<{ ok: boolean }>(dbPath, [
        'reject',
        wf,
        'pr',
        '--by',
        'reviewer',
        '--text',
        `reject #${attempt}`,
      ]);
      runCliJson<{ ok: boolean }>(dbPath, ['close', wf, rev.run, '--outcome', 'no_work']);
    }

    const tickStalled = runCliJson<CliTickResult>(dbPath, ['tick', wf]);
    assert.equal(
      tickStalled.orders.filter((o) => o.step === 'builder').length,
      0,
      'builder must not receive orders once stalled at 5 judgment rejects',
    );

    const statusStalled = runCliJson<CliStatusResult>(dbPath, ['status', wf]);
    stallSnapshot = statusStalled;
    const stalledDebt = statusStalled.debts.find((d) => d.path === 'pr');
    assert.ok(stalledDebt, 'status.debts must contain stalled pr');
    assert.equal(stalledDebt.stalled, true);
    assert.equal(stalledDebt.kind, 'judgment');

    const showStalled = runCliJson<CliArtifactRow[]>(dbPath, ['show', wf]);
    const stalledPr = requireArtifact(showStalled, 'pr');
    assert.equal(stalledPr.judgmentRejects, 5);

    // 8. Clear stall via `owenloop retry` and complete through reviewer + terminal merger.
    runCliJson<{ ok: boolean }>(dbPath, ['retry', wf, 'pr', '--text', retryReason]);
    const bRetry = requireOrderFor(runCliJson<CliTickResult>(dbPath, ['tick', wf]), 'builder');
    retryOrder = bRetry;
    assert.equal(bRetry.step, 'builder');
    const retryPrOwe = requireOwe(bRetry, 'pr');
    assert.equal(retryPrOwe.judgmentRejects, 0);
    const trailingRetryReason = retryPrOwe.reasons.at(-1);
    assert.ok(trailingRetryReason, 'retry order must carry trailing retry reason');
    assert.equal(trailingRetryReason.action, 'retry');
    assert.equal(trailingRetryReason.kind, 'structural');
    assert.equal(trailingRetryReason.text, retryReason);

    runCliJson<{ outcome: string }>(dbPath, [
      'green',
      wf,
      bRetry.run,
      'pr',
      '--value',
      JSON.stringify({ url: 'pr/final' }),
    ]);
    runCliJson<{ ok: boolean }>(dbPath, ['close', wf, bRetry.run]);

    const revFinal = requireOrderFor(runCliJson<CliTickResult>(dbPath, ['tick', wf]), 'reviewer');
    runCliJson<{ outcome: string }>(dbPath, [
      'green',
      wf,
      revFinal.run,
      'verdict',
      '--value',
      JSON.stringify({ approve: true }),
    ]);
    runCliJson<{ ok: boolean }>(dbPath, ['close', wf, revFinal.run]);

    const mergerFinal = requireOrderFor(runCliJson<CliTickResult>(dbPath, ['tick', wf]), 'merger');
    const mergeGreen = runCliJson<{ outcome: string }>(dbPath, [
      'green',
      wf,
      mergerFinal.run,
      'merge',
      '--value',
      JSON.stringify({ sha: 'q2-final' }),
      '--terminal',
    ]);
    assert.equal(mergeGreen.outcome, 'green');
    runCliJson<{ ok: boolean }>(dbPath, ['close', wf, mergerFinal.run]);

    const finalStatus = runCliJson<CliStatusResult>(dbPath, ['status', wf]);
    assert.equal(finalStatus.done, true);
    assert.deepEqual(finalStatus.debts, []);
    assert.deepEqual(finalStatus.eligible, []);

    const finalShow = runCliJson<CliArtifactRow[]>(dbPath, ['show', wf]);
    const mergeArt = requireArtifact(finalShow, 'merge');
    assert.equal(mergeArt.acceptance, 'green');
    assert.equal(mergeArt.terminal, true);

    // Optional test hook invoked before try/finally cleanup (used by NC10).
    options.onBeforeCleanup?.(scratchDir);

    const durationMs = Math.max(1, Date.now() - startMs);
    const assertions: OpsEvidenceAssertion[] = [
      {
        assertionId: 'q2.open-claim-stale-restamp',
        kind: 'cli-compat',
        verdict: stalePrOwe.version === 2 && stalePrOwe.reasons.length === 0 ? 'pass' : 'fail',
        detail: {
          summary: 'Open builder claim restamps owes[pr].version to 2 while preserving empty stale reasons',
        },
      },
      {
        assertionId: 'q2.rejected-artifact-unavailable',
        kind: 'cli-compat',
        verdict:
          rejectedPr.acceptance === 'rejected' &&
          tickWhileOpen.orders.length === 0 &&
          reviewerBlocked.blockedOn.includes('pr')
            ? 'pass'
            : 'fail',
        detail: {
          summary: 'Rejected pr blocks downstream reviewer/merger and emits zero downstream orders',
        },
      },
      {
        assertionId: 'q2.exact-once-reason-delivery',
        kind: 'cli-compat',
        verdict: b2PrOwe.version === 2 && b2PrOwe.reasons.length === 1 ? 'pass' : 'fail',
        detail: {
          summary: 'Next builder claim receives exact-once rejection reason at fromVersion 1',
        },
      },
      {
        assertionId: 'q2.stall-at-max-attempts',
        kind: 'cli-compat',
        verdict: stalledDebt.stalled === true && stalledPr.judgmentRejects === 5 ? 'pass' : 'fail',
        detail: {
          summary: 'delivery.yaml builder stalls after 5 judgment rejects',
        },
      },
      {
        assertionId: 'q2.retry-and-terminal-merge',
        kind: 'cli-compat',
        verdict:
          retryPrOwe.judgmentRejects === 0 &&
          finalStatus.done === true &&
          mergeArt.terminal === true
            ? 'pass'
            : 'fail',
        detail: {
          summary: 'retry clears judgment stall with guidance and workflow reaches terminal green merge',
        },
      },
    ];

    const metrics: OpsEvidenceMetric[] = [
      {
        metricId: 'q2.stalled_reject_count',
        version: 1,
        coverage: 'observed',
        valueInt: stalledPr.judgmentRejects,
        valueUnit: 'count',
      },
      {
        metricId: 'q2.exact_once_delivered_reasons',
        version: 1,
        coverage: 'observed',
        valueInt: b2PrOwe.reasons.length,
        valueUnit: 'count',
      },
      {
        metricId: 'q2.harness_duration',
        version: 1,
        coverage: 'observed',
        valueInt: durationMs,
        valueUnit: 'ms',
      },
    ];

    const journey: JourneyV1 = {
      executionId: `q2-${wf}-${randomUUID()}`,
      idempotencyKey: `q2-delivery-${wf}`,
      sourceKind: JOURNEY_SOURCE_KIND,
      workflow: 'delivery.yaml',
      rejectedPath: 'pr',
      reasonText,
      expectedVersion: 2,
      deliveredReasons: b2PrOwe.reasons,
      downstreamStates,
      openClaimOrder: openClaimSnapshot,
      stalledAtRejects: stalledPr.judgmentRejects,
      retryReason,
      retentionDays,
      boundary: 'local-cli',
      assertions,
      metrics,
    };

    evidence = mapJourneyToOpsEvidence(journey);
  } finally {
    cleanupRemoved = cleanupScratchDir(scratchDir);
  }

  const outPath = options.evidenceOutPath ?? process.env['OWENLOOP_Q2_EVIDENCE_OUT'];
  if (typeof outPath === 'string' && outPath.trim().length > 0) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  }

  return {
    evidence,
    openClaimSnapshot,
    nextClaimOrder,
    stallSnapshot,
    retryOrder,
    scratchDir,
    cleanupRemoved,
  };
}
