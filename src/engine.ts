import { valueDigestHex } from './crypto/canonical.ts';
import { assessContract, candidateSetDigest, evidenceDigest, inheritedBindingAssessment, invocationId, jsonOnly, record, validCandidate, validSnapshot } from './invocation.ts';
import { cancelCleanupSteps } from './defs.ts';
import {
  CallsProjectionError,
  callsGateStems,
  callsInputStem,
  isCallsInputProjection,
  resolveCallsInputValue,
} from './calls-inputs.ts';
import type { InvocationHostAuthority, ApplyChoiceResult, AssessedCandidate, CandidateAssessment, DecisionSnapshot, DecisionSnapshotResult, DefRef, InvocationBinding, InvocationCandidate, InvocationEvidence, InvocationKey, InvocationStatus, InvocationBindingSource, InvocationRelayKey, VerifiedInvocationReceipt } from './types.ts';
/**
 * The engine — the stateful layer that turns model decisions (model.ts) into
 * writes, under the store's `BEGIN IMMEDIATE` transactions.
 *
 * Invariant upheld here: **every mutation ends with `settle()`** — materialize
 * any newly-owed outputs and run the level-triggered cascade (§11.8/§12.3) to a
 * fixpoint. So the store always reflects the maintained state, and `status` is a
 * pure read. The commit-time CAS (§12.2) compares each run's claim fingerprint
 * (snapshotted on the run) against current input versions; a moved input
 * born-rejects the output instead of greening it.
 */

import {
  elementPath,
  parseElement,
  parseWorkdirFrom,
  sealPath,
} from './paths.ts';
import {
  collectionProduces,
  activeJudgesForStem,
  computeFingerprint,
  eligibleFirings,
  fingerprintMatches,
  groupBlockingWinner,
  isEscalated,
  isGreen,
  judgeNameOf,
  maintainDecisions,
  owedSchema,
  pendingOwed,
  plainConsumes,
  rejectionEpisode,
  requiredInputs,
  workflowDone,
  workflowStatus,
} from './model.ts';
import type { ArtifactMap, CascadeOp, ChildStatusSummary, Firing, TimeFacts, WorkflowStatus } from './model.ts';
import { summarizeIssues, validateValue } from './schema.ts';
import type { SchemaIssue } from './schema.ts';
import { hashDef } from './defs.ts';
import { checkInterfaceCompatibility } from './implements.ts';
import { isDefDigest, parseWorkflowCoordinate } from './store/types.ts';
import { parseVersionedCallTarget } from './bundle/call-target.ts';
import { applyCapabilityMappings, applyCapabilityRewrites, claimMatches, composeCapabilities, resolveStepCapabilities } from './capabilities.ts';
import type { ClaimReadyResult, ReadyClaimPlan, ReadyFiring, ReadyOptions, ResolvedStepContext, SnapshotReadyResult } from './types.ts';
import type { CapabilityMappings, CapabilityRewrites, CrewStamps } from './capabilities.ts';
import type { MatchMode } from './capabilities.ts';
import { localMidnightMs, nowMs, randId } from './util.ts';
import type { Store, WorkflowRow } from './store.ts';
import type {
  ArtifactBind,
  ArtifactData,
  Author,
  ClaimOrder,
  ClaimWorkdirInputV1,
  Fingerprint,
  InterfaceCallBinding,
  JsonSchema,
  Order,
  StepDef,
  ReasonEntry,
  RejectKind,
  ReasonAction,
  WorkflowDef,
  WorkflowInterfaceClaim,
  WorkflowInterfaceSignature,
} from './types.ts';
import { isCallStep } from './types.ts';
import { createDefInstructionSource, OrderResolver } from './order-resolver.ts';
import { publicOrderV1 } from './order-projection.ts';
import type { OrderInstructionSource, ResolvedInstructions } from './order-resolver.ts';

export type { Order } from './types.ts';

const DEFAULT_REAP_TTL_MS = 2 * 60 * 60 * 1000; // 2h
/**
 * REL-4: hard cap on `calls:` composition depth (root instance = depth 0), a
 * defense-in-depth bound independent of construction-time cycle validation.
 * Generous — real compositions in this repo are depth 2–3; the bound only trips
 * on a pathological chain (typically a `calls:` cycle that bypassed load-time
 * validation via a hand-wired `Engine` + custom `DefResolver`). See
 * `maintainCalls` (spawn-time refusal) and `tickInternal` (descent guard).
 */
const DEFAULT_MAX_CALL_DEPTH = 64;

/**
 * What one escalation promotion did, as computed for one offer. Engine-internal
 * bookkeeping: it becomes the `metadata` of the artifact-history record and the
 * `escalated: true` flag on the order. It is never stored as engine state — the
 * promotion itself is re-derived on every offer (`routingFor`).
 */
interface EscalationRecord {
  /** The owed output whose reject count crossed the threshold. */
  path: string;
  /** The escalation target, i.e. what the offer composed with instead. */
  to: string;
  /** The step's authored `escalation.after`, for the record. */
  after: number;
  /** The crossing count at the moment of this offer (>= `after`). */
  judgmentRejects: number;
  /** Rejection-episode ordinal — see `rejectionEpisode`. Keys the one record. */
  episode: number;
  /** The artifact's version when this offer was made, for the history record
   *  only (the record itself is anchored at version 0 — see
   *  `recordEscalation`). Taken from the in-tx `arts` snapshot, so writing the
   *  record costs no extra store read. */
  atVersion: number;
  /** The run's own modifier, which this offer did NOT use. Absent on an
   *  unmodified run: the promotion is from bare capabilities. */
  from?: string;
}

/** The artifact-history `action` written when an escalation promotes an offer. */
const ESCALATION_ACTION = 'escalated';
const BIND_ACTION = 'bound';

/**
 * F2: a typed refusal for a produced-value/input-value schema mismatch, thrown
 * by `createInstance` (seed provide) and `provideInput`. Distinct from a bare
 * `Error` so callers that need to distinguish "this value doesn't fit the
 * schema" from a genuine bug (e.g. `maintainCalls`'s STEP 3/STEP 5, which must
 * turn a CHILD's schema refusal into a debt on the parent rather than crash
 * the parent's tick) can catch narrowly instead of blanket-catching.
 */
export class SchemaRefusalError extends Error {
  readonly inputName: string;
  readonly issues: SchemaIssue[];
  /**
   * B2: the gate fingerprint of the exact parent snapshot the failed validation
   * saw, captured inside the validating transaction and attached before this
   * error is rethrown out to `maintainCalls`. `recordCallsSchemaReject` compares
   * it to the gate fingerprint at recording time so a refusal recorded after a
   * concurrent VALID gate advance is discarded instead of stamped onto (and
   * thereby stalling) the valid update. Mutable and optional: set by the thrower
   * (`provisionCallsChild`) once the snapshot is known; absent means "no snapshot
   * carried" and the recorder falls back to today's stamp-fresh behavior.
   */
  gateFingerprint?: Fingerprint;

  constructor(inputName: string, issues: SchemaIssue[]) {
    super(`input '${inputName}' failed schema: ${summarizeIssues(issues)}`);
    this.name = 'SchemaRefusalError';
    this.inputName = inputName;
    this.issues = issues;
  }
}

/**
 * WS-6: a `calls:` step resolved to a child definition that is NOT the one the
 * parent's own bundle pinned. Thrown from inside `provisionCallsChild`'s
 * transaction, so the whole provisioning tx rolls back — no child row, no
 * partial input sync — and `maintainCalls` converts it into a visible debt on
 * the parent's `calls:` artifact (see `recordCallsDigestReject`). The failure
 * mode this prevents is silent: without it, a newer install of the same package
 * would let a running parent spawn a DIFFERENT workflow body than the one it was
 * pinned against, and nothing would say so.
 */
export class CallsPinError extends Error {
  override readonly name = 'CallsPinError';
  /** The `calls:` target text exactly as the parent def wrote it. */
  readonly target: string;
  /** Human-readable statement of which pin was violated and how. */
  readonly detail: string;

  constructor(target: string, detail: string) {
    super(`calls target '${target}' failed its pin check: ${detail}`);
    this.target = target;
    this.detail = detail;
  }
}

/**
 * A caller-supplied start binding is missing, malformed, unresolved, or
 * incompatible. This is a named 400-class refusal: no workflow row exists when
 * it is thrown from the public start path.
 */
export class InterfaceBindingRefusalError extends Error {
  override readonly name = 'InterfaceBindingRefusalError';
  readonly workflow: string;
  readonly step: string;
  readonly interfaceName?: string;
  readonly interfaceVersion?: string;
  readonly detail: string;

  constructor(
    workflow: string,
    step: string,
    claim: Partial<WorkflowInterfaceClaim> | undefined,
    detail: string,
  ) {
    const interfaceName = typeof claim?.name === 'string' && claim.name.trim() !== '' ? claim.name : undefined;
    const interfaceVersion = typeof claim?.version === 'string' && claim.version.trim() !== '' ? claim.version : undefined;
    const coordinate = interfaceName === undefined
      ? 'an unknown interface coordinate'
      : `'${interfaceName}${interfaceVersion === undefined ? '' : `@${interfaceVersion}`}'`;
    super(
      `refusing to start workflow '${workflow}': interface binding for ${coordinate} `
      + `(step '${step}') ${detail}`,
    );
    this.workflow = workflow;
    this.step = step;
    this.interfaceName = interfaceName;
    this.interfaceVersion = interfaceVersion;
    this.detail = detail;
  }
}

/**
 * A persisted interface binding no longer agrees with the optimistically
 * resolved child at spawn time. The provision transaction rolls back and the
 * parent call artifact receives one visible structural refusal.
 */
export class InterfaceCallPinError extends Error {
  override readonly name = 'InterfaceCallPinError';
  readonly interface: WorkflowInterfaceClaim;
  readonly target: string;
  readonly detail: string;

  constructor(claim: WorkflowInterfaceClaim, target: string, detail: string) {
    super(`interface call '${claim.name}@${claim.version}' bound to '${target}' failed its pin check: ${detail}`);
    this.interface = { ...claim };
    this.target = target;
    this.detail = detail;
  }
}

function sameInterfaceClaim(a: WorkflowInterfaceClaim, b: WorkflowInterfaceClaim): boolean {
  return a.name === b.name && a.version === b.version;
}

function callTargetLabel(step: StepDef): string {
  if (step.calls !== undefined) return step.calls;
  const claim = step.callsInterface;
  return claim === undefined ? '<invalid call step>' : `${claim.name}@${claim.version}`;
}

function hasExactImplementationClaim(def: WorkflowDef, expected: WorkflowInterfaceClaim): boolean {
  const claims = def.x?.implements;
  if (!Array.isArray(claims)) return false;
  return claims.some((claim) => {
    if (typeof claim !== 'object' || claim === null || Array.isArray(claim)) return false;
    const record = claim as Record<string, unknown>;
    const keys = Object.keys(record);
    return keys.length === 2
      && keys.every((key) => key === 'name' || key === 'version')
      && record.name === expected.name
      && record.version === expected.version;
  });
}

/**
 * WS-6: check that `childDef` is the definition the parent's own bundle pinned
 * for the `calls:` target `target`. Returns `undefined` when the edge is fine,
 * or a human-readable violation string.
 *
 * THREE CASES, and the FIRST two are the whole point of the check:
 *
 *  1. `target` is BARE and `parentDef` came from a CAS bundle
 *     (`parentDef.bundleDigest` is set). The pin is BUNDLE-digest equality: the
 *     v2 bundle format carries no per-workflow digest, and `assertLockCoverage`
 *     deliberately skips non-versioned refs, so a sibling's pin IS its
 *     containing bundle's own digest. `childDef.bundleDigest` must equal
 *     `parentDef.bundleDigest`.
 *
 *  2. `target` is an explicit `namespace/name@version` reference, optionally
 *     followed by `#workflow`, AND the parent bundle's manifest `lock` names
 *     its base coordinate. The lock value is a canonical BUNDLE
 *     digest (`bundle.yaml.lock` validates lowercase 64-hex; `assertLockCoverage`
 *     requires an entry for every versioned target), so it is compared against
 *     `childDef.bundleDigest` — NOT against `defInstructionDigest`, which
 *     projects one definition and is a different digest kind entirely.
 *
 *  3. Everything else — a parent with no CAS provenance, or a versioned target
 *     with no lock entry reachable — is UNPINNED and passes. This is what keeps
 *     every filesystem def, every `owenloop add` def, and every legacy unpinned
 *     instance behaving exactly as before: no provenance, no check.
 */
function callsPinViolation(
  parentDef: WorkflowDef,
  childDef: WorkflowDef,
  target: string,
): string | undefined {
  if (target.includes('/')) {
    const lockKey = target.includes('#') ? parseVersionedCallTarget(target, parseWorkflowCoordinate).coordinate : target;
    const pinned = parentDef.bundleLock?.[lockKey];
    if (pinned === undefined) {
      return parentDef.bundleDigest !== undefined && target.includes('#')
		? `parent bundle has no lock for exact target ${lockKey}`
		: undefined;
    }
    if (childDef.bundleDigest === undefined) {
      return `parent bundle pins it to ${pinned} but the resolved definition carries no bundle provenance`;
    }
    if (childDef.bundleDigest !== pinned) {
      return `parent bundle pins it to ${pinned} but the resolved definition comes from ${childDef.bundleDigest}`;
    }
    return undefined;
  }
  if (parentDef.bundleDigest === undefined) return undefined; // parent not CAS-installed — unpinned
  if (childDef.bundleDigest !== parentDef.bundleDigest) {
    const found = childDef.bundleDigest ?? 'no bundle (a project-local or add-installed definition)';
    return `a bare calls: target must be a sibling in the parent's own bundle ${parentDef.bundleDigest}, but it resolved to ${found}`;
  }
  return undefined;
}

/**
 * §tick-deferred: an eligible firing the tick did NOT promote to an order, tagged
 * with why. `'in-flight'` — the step's task is already claimed by an open run;
 * `'cadence'` — the step's inter-run gap has not elapsed; `'daily-budget'` — the
 * step's daily run allowance is exhausted (binding over parallel); `'parallel-cap'`
 * — the step's concurrency cap is the binding constraint. Always emitted by
 * `applySchedule` or `tick`; never alters which firings are selected or claimed.
 * `'capability-mismatch'` (A2) — the tick caller passed a capability filter that does not
 * intersect the step's declared capabilities, so a peer orchestrator serving other
 * capabilities leaves it for the matching caller; `'workdir-unresolved'` — a
 * workdirFrom path in a consumed artifact was missing, non-object, or not a
 * non-empty string, so no order or run was emitted.
 */
export type DeferredReason =
  | 'in-flight'
  | 'cadence'
  | 'daily-budget'
  | 'parallel-cap'
  | 'capability-mismatch'
  | 'workdir-unresolved';

export interface DeferredFiring {
  step: string;
  key: string;
  index?: number;
  inputs: string[];
  outputs: string[];
  reason: DeferredReason;
  /** Readable detail for deferrals whose reason alone is not actionable. */
  detail?: string;
  /**
   * §23.6.8 deep tick: which instance this deferred firing belongs to.
   * Convention — **absent = the ticked ROOT instance; present = the named
   * descendant.** A deep `tick(root)` folds each live `calls:` child's own
   * `TickResult` up: a child-originated entry is stamped with the child's
   * workflow id (a grandchild's already-stamped id is preserved), while the
   * root frame's own deferrals stay unstamped. Lets a driver tell whose
   * `in-flight`/`cadence`/… deferral it is reading without ambiguity.
   */
  workflow?: string;
}

interface DeferredClaim {
  deferred: DeferredFiring;
}

/**
 * The result of a `tick`. §23.6.8: a deep `tick(root)` (the default) descends
 * into every live `calls:` child and folds the whole subtree's work into this
 * one result — `orders` are flattened (each `Order` carries its own
 * `workflow`, so a driver dispatches/commits by `order.workflow`), `reaped` is
 * summed across the tree, `dueAt` is the min across the tree, and `deferred`
 * entries are stamped with their originating instance (absent = this root; see
 * `DeferredFiring.workflow`). `workflow` below always stays the ROOT (ticked)
 * id — child results are folded, never returned as the root. `tick(wf,
 * { deep: false })` (CLI `--shallow`) restores the pre-deep behavior: only this
 * instance's own orders/reaps/deferrals.
 */
export interface TickResult {
  workflow: string;
  orders: Order[];
  reaped: number;
  deferred: DeferredFiring[];
  /**
   * The earliest pending time-trigger (ms epoch) among idle evaluators, if any.
   * Absent when the workflow has no idle steps. An external scheduler uses this
   * to decide when to next wake the instance.
   */
  dueAt?: number;
}

/**
 * §28: `status()`'s return shape — the pure `WorkflowStatus` plus an
 * engine-level enrichment that needs both the pinned snapshot (from the
 * store row) and the currently-loaded live def (from the resolver), which is
 * why it lives here rather than in the pure `model.ts`.
 */
export interface EngineWorkflowStatus extends WorkflowStatus {
  /** §28: true when the def currently loaded for this workflow's name differs
   *  (by content hash) from the snapshot this instance is pinned to. Present
   *  (true/false) whenever the instance has a pinned snapshot; absent for a
   *  legacy un-pinned instance (nothing to compare) or when the live def
   *  can't currently be resolved at all (can't determine drift, not "no
   *  drift"). Informational — the engine keeps operating from the pinned
   *  snapshot regardless; clear the drift by running `owenloop adopt <wf>`. */
  defDrift?: boolean;
  invocations?: Record<string, InvocationStatus>;
}

export interface CommitResult {
  path: string;
  outcome:
    | 'green' | 'born-rejected' | 'schema-rejected'
    // §24: a producer's `green()` call against a produce with `judges:`
    // declared lands `submitted`, not `green` — the value is committed and the
    // version bumped, but the artifact awaits sign-off (§4.4).
    | 'submitted'
    // §24: a judge-step actor's `green()` call against a `submitted` stem
    // records its ledger slot but doesn't necessarily flip the artifact green
    // yet (other judges may still be pending) — 'approved' distinguishes that
    // from 'green' (every active judge has now signed the current version).
    | 'approved'
    // §26: refused because this commit would violate its produce-group's
    // exactlyOne/atMostOne exclusivity contract — a sibling already won. Like
    // schema-rejected, the value is NOT committed, no counters are bumped, and
    // the run/lease is left open for the caller to close as it sees fit.
    | 'group-rejected';
  reason?: string;
  /** the schema violations, when `outcome` is `schema-rejected` (§18) */
  issues?: SchemaIssue[];
}

/** The outcome of an `emit` (collection accretion) — possibly schema-refused. */
export interface EmitResult {
  outcome: 'emitted' | 'born-rejected' | 'schema-rejected' | 'sealed-rejected';
  /** the element paths created (empty unless `emitted`) */
  created: string[];
  reason?: string;
  issues?: SchemaIssue[];
}

export interface CreateOpts {
  title?: string;
  params?: Record<string, string>;
  /** values for inputs provided at start (keyed by input name) */
  provide?: Record<string, Record<string, unknown>>;
  /** Mode 2: parent-coordinate link for a child instance spawned by a calls: step. Persisted to store; used only to cascade the child's outcome back up. */
  producedBy?: { parentWf: string; parentPath: string };
  producedByInvocation?: string;
  /**
   * The ONE routing modifier this instance carries at a time. Must be a member
   * of the def's declared `modifiers` set — `createInstance` throws
   * {@link ModifierRefusalError} otherwise, rather than starting a run that
   * would compose capabilities no crew was ever bound to. After creation, the
   * engine may replace it only through a def-declared artifact bind during
   * acceptance.
   *
   * Absent = an unmodified run: every step is offered on bare capabilities.
   * An escalated re-offer carries its own target modifier per-offer without
   * rewriting this stored value.
   */
  modifier?: string;
  /**
   * Hub-selected interface implementations. Every entry is validated and the
   * complete normalized set is pinned immutably before the root row is written,
   * then inherited by calls children.
   */
  interfaceBindings?: InterfaceCallBinding[];
}

/**
 * Thrown by `createInstance` when the requested modifier is not in the def's
 * declared `modifiers` set (including the case of a def that declares none).
 * Its own class so the hub can map it to a 400 instead of an opaque 500 —
 * this is a caller mistake, not an engine fault.
 */
export class ModifierRefusalError extends Error {
  readonly defName: string;
  readonly modifier: string;
  /** The def's declared modifier set — empty when the def declares none. */
  readonly declared: string[];
  constructor(defName: string, modifier: string, declared: string[]) {
    super(
      declared.length === 0
        ? `workflow '${defName}' declares no modifiers:, so it cannot be started with modifier '${modifier}'`
        : `modifier '${modifier}' is not declared by workflow '${defName}' (declared: ${declared.join(', ')})`,
    );
    this.name = 'ModifierRefusalError';
    this.defName = defName;
    this.modifier = modifier;
    this.declared = declared;
  }
}

/**
 * Map a definition name to its `WorkflowDef`, or throw if there is none.
 *
 * WS-6 widened this with an OPTIONAL second parameter. `from` is the def that
 * NAMED `defName` — supplied only by the `calls:` spawn path, where the naming
 * def's own CAS bundle scope decides which `defName` a bare reference means (a
 * bare `calls: build` inside bundle A must reach bundle A's `build`, never an
 * unrelated `build` from bundle B). Because the parameter is optional, every
 * existing single-argument resolver — including a host's hand-written one —
 * keeps today's exact behavior with no change: a resolver that ignores `from`
 * simply performs the flat lookup it always did. Interface bindings add the
 * optional third `bundleDigest`: store-backed resolvers use it to prefer the
 * exact digest-scoped alias, while the engine independently verifies the
 * returned definition's digest before accepting or spawning it.
 */
export type DefResolver = (
  defName: string,
  from?: WorkflowDef,
  /** Exact CAS bundle digest requested by a persisted interface binding. */
  bundleDigest?: string,
) => WorkflowDef;

/**
 * A push notification of a committed engine change, delivered to observers
 * registered via {@link Engine.subscribe}. Lets an in-process host react the
 * instant the graph advances instead of polling `tick`/`status`.
 *
 * - `instance`  — a new workflow was created (and its inputs seeded).
 * - `commit`    — a state-changing verb landed on `path` (`outcome` is present
 *                 for the producer verbs green/emit/seal, including a refusal).
 * - `closed`    — a run's lease was released.
 * - `settled`   — the derived view AFTER the cascade: a host re-`tick`s only
 *                 when `eligible` is non-empty, and learns completion via `done`.
 *   A state-changing verb fires its specific event followed by a `settled`.
 */
export type EngineEvent =
  | { type: 'instance'; workflow: string; def: string }
  | {
      type: 'commit';
      workflow: string;
      run?: string;
      path: string;
      action: 'green' | 'emit' | 'seal' | 'reject' | 'retract' | 'skip' | 'retry' | 'provide' | 'ask';
      outcome?: CommitResult['outcome'] | EmitResult['outcome'];
    }
  | { type: 'closed'; workflow: string; run: string; outcome: 'ok' | 'no_work' | 'released' | 'failed' | 'skipped' }
  | { type: 'settled'; workflow: string; done: boolean; eligible: string[] };

/** A synchronous observer of {@link EngineEvent}s. */
export type EngineListener = (event: EngineEvent) => void;

/**
 * Why the reaper cleared a stranded lease, surfaced per entry in
 * {@link Engine.reapWithDetails} `details` (and printed by the CLI `reap`
 * command). Distinguishes the liveness failures from the bookkeeping ones:
 * - `heartbeat-lost` — no beat within the effective reap TTL (the anchor rule
 *   `max(claimedAt, heartbeatAt) + ttl` lapsed): the job went silent.
 * - `max-lease-exceeded` — a *configured* max-lease cap expired the lease even
 *   though it was still beating (total lifetime since `claimedAt` passed the
 *   cap). Only possible when `maxLeaseMs`/per-step `maxLease` is set.
 * - `run-missing` — the task was claimed but has no run row.
 * - `run-closed` — the owning run already closed (its outcome is set).
 * - `forced` — an admin `reap --now` (`ttlOverride: 0`) cleared a lease that
 *   was still fresh under the real TTL rules; reported instead of a misleading
 *   liveness reason so the output does not look like the job failed.
 */
export type ReapReason =
  | 'heartbeat-lost'
  | 'max-lease-exceeded'
  | 'run-missing'
  | 'run-closed'
  | 'forced';

/** One cleared-lease entry from {@link Engine.reapWithDetails}. */
export interface ReapDetail {
  step: string;
  key: string;
  run?: string;
  reason: ReapReason;
}

export class Engine {
  readonly store: Store;
  private readonly resolveDef: DefResolver;
  private readonly invocationAuthority?: InvocationHostAuthority;
  /**
   * The reference-mode instruction boundary (WP-B1): where an order's
   * `defDigest` turns back into exact authored instructions. Injected when a
   * host supplies a WP-A3-compatible source; otherwise a loaded-definition
   * adapter that still emits and resolves reference orders (not a
   * compatibility mode). Public read-only facade: {@link Engine.resolver}.
   */
  private readonly instructionSource: OrderInstructionSource;
  private readonly readVerifiedBundleLock: ((digest: string) => Readonly<Record<string, string>>) | undefined;
  readonly resolver: OrderResolver;
  private readonly reapTtlMs: number;
  private readonly maxLeaseMs: number | undefined;
  private readonly maxCallDepth: number;
  private readonly listeners = new Set<EngineListener>();
  private readonly onListenerError?: (err: unknown, event: EngineEvent) => void;
  /** M2B: recursion guard — set of parentWf ids currently inside maintainCalls. */
  private readonly _inMaintainCalls = new Set<string>();

  constructor(
    store: Store,
    resolveDef: DefResolver,
    opts: {
      /** Trusted per-instance authority; absent raw engines refuse invocation/CAS readiness. */
      invocationAuthority?: InvocationHostAuthority;
      reapTtlMs?: number;
      /** A3 (REL-8): OPT-IN hard cap on total lease lifetime (claimedAt +
       *  maxLease), enforced regardless of heartbeats. Unset (the default) means
       *  NO cap — a correctly heartbeating job runs as long as it needs, and the
       *  anchor rule (reap TTL vs. last beat) is the only liveness bound. Set it
       *  only as a runaway backstop; a per-step `maxLeaseMs` overrides it. */
      maxLeaseMs?: number;
      /** REL-4: hard cap on `calls:` composition depth (root = 0). Falls back to
       *  DEFAULT_MAX_CALL_DEPTH (64). Defense in depth against a calls: cycle
       *  that bypassed load-time validation (e.g. a hand-wired custom resolver). */
      maxCallDepth?: number;
      /** A listener registered up front, equivalent to a `subscribe` call. */
      onEvent?: EngineListener;
      /** Where a throwing listener's error goes (default: swallowed). */
      onListenerError?: (err: unknown, event: EngineEvent) => void;
      /**
       * WP-A3-compatible digest/instruction source (WP-B1 seam). When
       * supplied, `buildOrder` takes definition digests from it and
       * resolution reads its verified records; when absent, the engine
       * builds a loaded-definition adapter (same reference-mode behavior,
       * no legacy fallback).
       */
      instructionSource?: OrderInstructionSource;
      /** Verify a persisted CAS parent's manifest lock by bundle digest, without an index lookup. */
      readVerifiedBundleLock?: (digest: string) => Readonly<Record<string, string>>;
    } = {},
  ) {
    this.store = store;
    this.resolveDef = resolveDef;
    this.invocationAuthority = opts.invocationAuthority;
    this.instructionSource = opts.instructionSource ?? createDefInstructionSource();
    this.readVerifiedBundleLock = opts.readVerifiedBundleLock;
    this.resolver = new OrderResolver(this.instructionSource);
    this.reapTtlMs = opts.reapTtlMs ?? DEFAULT_REAP_TTL_MS;
    this.maxLeaseMs = opts.maxLeaseMs;
    this.maxCallDepth = opts.maxCallDepth ?? DEFAULT_MAX_CALL_DEPTH;
    if (opts.onEvent) this.listeners.add(opts.onEvent);
    this.onListenerError = opts.onListenerError;
  }

  /** An incomplete or non-boolean host cannot grant definition authority. */
  private verifyInvocationDefinition(def: WorkflowDef, target?: string): boolean {
    const authority = this.invocationAuthority;
    return typeof authority?.verifyDefinition === 'function'
      && typeof authority.withDefinitions === 'function'
      && authority.verifyDefinition(def, target) === true;
  }

  private withInvocationDefinitions<T>(defs: readonly WorkflowDef[], operation: () => T): T {
    const authority = this.invocationAuthority;
    if (typeof authority?.verifyDefinition !== 'function' || typeof authority.withDefinitions !== 'function') {
      throw new Error('invocation host authority unavailable');
    }
    // Only the synchronous guarded operation can supply the result. A malformed
    // host cannot manufacture a receipt/claim result or defer a write until after
    // its guard has exited. The host is trusted to establish the actual guard.
    let active = true;
    let completed: { value: T } | undefined;
    let called = false;
    try {
      authority.withDefinitions(defs, () => {
	if (!active || called) throw new Error('invocation host guard must execute once synchronously');
	called = true;
	const value = operation();
	completed = { value };
	return value;
      });
      if (!completed) throw new Error('invocation host guard did not complete the operation');
      return completed.value;
    } finally { active = false; }
  }

  /**
   * Register a synchronous observer of engine changes; returns an idempotent
   * unsubscribe. Listeners fire AFTER a mutation's transaction commits, so they
   * observe fully-committed, settled state. A throwing listener is isolated
   * (routed to `onListenerError`) and never rolls back the commit or starves
   * its siblings. See {@link EngineEvent}.
   */
  subscribe(listener: EngineListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // ---- instance lifecycle ----------------------------------------------------

  /** Validate, resolve, and JSON-normalize every supplied start binding. */
  private normalizeInterfaceBindings(
    defName: string,
    def: WorkflowDef,
    supplied: InterfaceCallBinding[] | undefined,
  ): { bindings: InterfaceCallBinding[]; targets: WorkflowDef[] } {
    const raw: unknown = supplied ?? [];
    const refuse = (
      step: string,
      claim: Partial<WorkflowInterfaceClaim> | undefined,
      detail: string,
    ): never => {
      throw new InterfaceBindingRefusalError(defName, step, claim, detail);
    };
    const rawBindings = Array.isArray(raw)
      ? raw
      : refuse('interfaceBindings', undefined, 'must be supplied as an array');

    const bindings: InterfaceCallBinding[] = [];
    const targets: WorkflowDef[] = [];
    for (const [index, candidate] of rawBindings.entries()) {
      const stepLabel = `interfaceBindings[${index}]`;
      if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
        refuse(stepLabel, undefined, 'must be an object');
      }
      const candidateRecord = candidate as unknown as Record<string, unknown>;
      const extraBindingKeys = Object.keys(candidateRecord)
        .filter((key) => key !== 'interface' && key !== 'target' && key !== 'digest' && key !== 'signature');
      if (extraBindingKeys.length > 0) {
        refuse(stepLabel, undefined, `has unknown field${extraBindingKeys.length === 1 ? '' : 's'} ${extraBindingKeys.join(', ')}`);
      }

      const cloned = (() => {
        try {
          const json = JSON.stringify(candidateRecord);
          if (json === undefined) return refuse(stepLabel, undefined, 'is not JSON-serializable');
          return JSON.parse(json) as Record<string, unknown>;
        } catch (error) {
          if (error instanceof InterfaceBindingRefusalError) throw error;
          return refuse(stepLabel, undefined, `is not JSON-serializable: ${(error as Error).message}`);
        }
      })();

      const interfaceValue = cloned.interface;
      if (typeof interfaceValue !== 'object' || interfaceValue === null || Array.isArray(interfaceValue)) {
        refuse(stepLabel, undefined, ".interface must be a map with exactly 'name' and 'version'");
      }
      const interfaceRecord = interfaceValue as Record<string, unknown>;
      const claim: Partial<WorkflowInterfaceClaim> = {
        ...(typeof interfaceRecord.name === 'string' ? { name: interfaceRecord.name } : {}),
        ...(typeof interfaceRecord.version === 'string' ? { version: interfaceRecord.version } : {}),
      };
      const extraInterfaceKeys = Object.keys(interfaceRecord).filter((key) => key !== 'name' && key !== 'version');
      if (extraInterfaceKeys.length > 0) {
        refuse(stepLabel, claim, `.interface has unknown field${extraInterfaceKeys.length === 1 ? '' : 's'} ${extraInterfaceKeys.join(', ')}`);
      }
      const interfaceName = typeof interfaceRecord.name === 'string' && interfaceRecord.name.trim() !== ''
        ? interfaceRecord.name
        : refuse(stepLabel, claim, '.interface.name must be a non-empty string');
      const interfaceVersion = typeof interfaceRecord.version === 'string' && interfaceRecord.version.trim() !== ''
        ? interfaceRecord.version
        : refuse(stepLabel, claim, '.interface.version must be a non-empty string');
      const normalizedClaim: WorkflowInterfaceClaim = {
        name: interfaceName,
        version: interfaceVersion,
      };
      if (bindings.some((binding) => sameInterfaceClaim(binding.interface, normalizedClaim))) {
        refuse(stepLabel, normalizedClaim, 'is duplicated; each exact name/version pair must have one unambiguous binding');
      }

      const target = typeof cloned.target === 'string'
        ? cloned.target
        : refuse(stepLabel, normalizedClaim, '.target must be an exact installed workflow coordinate');
      try {
        parseWorkflowCoordinate(target);
      } catch (error) {
        refuse(stepLabel, normalizedClaim, `.target is not an exact installed workflow coordinate: ${(error as Error).message}`);
      }
      const digest = typeof cloned.digest === 'string' && isDefDigest(cloned.digest)
        ? cloned.digest
        : refuse(stepLabel, normalizedClaim, '.digest must be a canonical lowercase 64-hex bundle digest');

      const signatureRecord = typeof cloned.signature === 'object'
        && cloned.signature !== null
        && !Array.isArray(cloned.signature)
        ? cloned.signature as Record<string, unknown>
        : refuse(stepLabel, normalizedClaim, '.signature must be a map with inputs and outputs arrays');
      const extraSignatureKeys = Object.keys(signatureRecord).filter((key) => key !== 'inputs' && key !== 'outputs');
      if (extraSignatureKeys.length > 0) {
        refuse(stepLabel, normalizedClaim, `.signature has unknown field${extraSignatureKeys.length === 1 ? '' : 's'} ${extraSignatureKeys.join(', ')}`);
      }
      const normalizeArtifacts = (value: unknown, path: 'inputs' | 'outputs'): WorkflowInterfaceSignature[typeof path] => {
        const artifacts = Array.isArray(value)
          ? value
          : refuse(stepLabel, normalizedClaim, `.signature.${path} must be an array`);
        return artifacts.map((artifact: unknown, artifactIndex: number) => {
          if (typeof artifact !== 'object' || artifact === null || Array.isArray(artifact)) {
            refuse(stepLabel, normalizedClaim, `.signature.${path}[${artifactIndex}] must be an object`);
          }
          const artifactRecord = artifact as Record<string, unknown>;
          const extraArtifactKeys = Object.keys(artifactRecord).filter((key) => key !== 'name' && key !== 'schema');
          if (extraArtifactKeys.length > 0) {
            refuse(
              stepLabel,
              normalizedClaim,
              `.signature.${path}[${artifactIndex}] has unknown field${extraArtifactKeys.length === 1 ? '' : 's'} ${extraArtifactKeys.join(', ')}`,
            );
          }
          const artifactName = typeof artifactRecord.name === 'string' && artifactRecord.name.trim() !== ''
            ? artifactRecord.name
            : refuse(stepLabel, normalizedClaim, `.signature.${path}[${artifactIndex}].name must be a non-empty string`);
          if (
            artifactRecord.schema !== undefined
            && typeof artifactRecord.schema !== 'boolean'
            && (typeof artifactRecord.schema !== 'object' || artifactRecord.schema === null || Array.isArray(artifactRecord.schema))
          ) {
            refuse(stepLabel, normalizedClaim, `.signature.${path}[${artifactIndex}].schema must be a JSON Schema object or boolean`);
          }
          return artifactRecord.schema === undefined
            ? { name: artifactName }
            : { name: artifactName, schema: artifactRecord.schema as JsonSchema };
        });
      };
      const signature: WorkflowInterfaceSignature = {
        inputs: normalizeArtifacts(signatureRecord.inputs, 'inputs'),
        outputs: normalizeArtifacts(signatureRecord.outputs, 'outputs'),
      };

      const targetDef = (() => {
        try {
          return this.resolveDef(target, def, digest);
        } catch (error) {
          return refuse(stepLabel, normalizedClaim, `cannot resolve target '${target}' at digest ${digest}: ${(error as Error).message}`);
        }
      })();
      if (targetDef.bundleDigest !== digest) {
        refuse(
          stepLabel,
          normalizedClaim,
          `resolved target '${target}' carries bundle digest ${targetDef.bundleDigest ?? '<none>'}, expected ${digest}`,
        );
      }
      if (!hasExactImplementationClaim(targetDef, normalizedClaim)) {
        refuse(
          stepLabel,
          normalizedClaim,
          `target '${target}' does not carry an exact valid x.implements claim for ${normalizedClaim.name}@${normalizedClaim.version}`,
        );
      }
      const targetOutputs = targetDef.outputs ?? [];
      if (targetOutputs.length !== 1) {
        refuse(
          stepLabel,
          normalizedClaim,
          `target '${target}' declares ${targetOutputs.length} public outputs; interface calls v1 requires exactly one`,
        );
      }

      const signatureInputNames = new Set(signature.inputs.map((input) => input.name));
      const targetInputNames = new Set(targetDef.inputs.map((input) => input.name));
      for (const interfaceStep of def.steps) {
        if (interfaceStep.callsInterface === undefined || interfaceStep.callsInterface.selection === 'invocation' || !sameInterfaceClaim(interfaceStep.callsInterface, normalizedClaim)) continue;
        for (const childInput of Object.keys(interfaceStep.callsInputs ?? {})) {
          if (!signatureInputNames.has(childInput)) {
            refuse(interfaceStep.name, normalizedClaim, `maps input '${childInput}', which the supplied interface signature does not declare`);
          }
          if (!targetInputNames.has(childInput)) {
            refuse(interfaceStep.name, normalizedClaim, `maps input '${childInput}', which target '${target}' does not declare`);
          }
        }
      }

      const compatibility = checkInterfaceCompatibility(signature, targetDef);
      if (!compatibility.compatible) {
        refuse(
          stepLabel,
          normalizedClaim,
          `target '${target}' is incompatible: ${compatibility.issues.map((issue) => issue.message).join('; ')}`,
        );
      }

      bindings.push({
        interface: normalizedClaim,
        target,
        digest,
        signature,
      });
      targets.push(targetDef);
    }

    for (const step of def.steps) {
      if (step.callsInterface === undefined || step.callsInterface.selection === 'invocation') continue;
      if (!bindings.some((binding) => sameInterfaceClaim(binding.interface, step.callsInterface!))) {
        refuse(step.name, step.callsInterface, 'is missing; every directly called interface must be bound at instance start');
      }
    }
    return { bindings, targets };
  }

  /** Pure child-insert guard over an already-normalized inherited binding set. */
  private assertDirectInterfaceBindings(
    defName: string,
    def: WorkflowDef,
    bindings: readonly InterfaceCallBinding[] | undefined,
  ): void {
    const result = inheritedBindingAssessment(def, bindings);
    if (result.kind === 'ineligible') {
      const pairs = def.steps.filter(s => s.callsInterface !== undefined && s.callsInterface.selection !== 'invocation')
        .map(step => ({ step, binding: (bindings ?? []).find(b => sameInterfaceClaim(b.interface, step.callsInterface!)) }));
      if (result.code === 'legacy-binding-missing') {
        const missing = pairs.find(p => !p.binding)!;
        throw new InterfaceBindingRefusalError(defName, missing.step.name, missing.step.callsInterface,
          'is missing from the inherited immutable binding set');
      }
      for (const pair of pairs) {
        const childInput = Object.keys(pair.step.callsInputs ?? {}).find(n => !pair.binding!.signature.inputs.some(i => i.name === n));
        if (childInput !== undefined) throw new InterfaceBindingRefusalError(defName, pair.step.name, pair.step.callsInterface,
          `maps input '${childInput}', which the inherited interface signature does not declare`);
      }
    }
  }

  /** Start a workflow instance: persist it, seed its declared inputs, settle. */
  createInstance(defName: string, opts: CreateOpts = {}): string {
    const def = this.resolveDef(defName);
    const normalized = this.normalizeInterfaceBindings(defName, def, opts.interfaceBindings);
    const id = randId('wf');
    const createOpts: CreateOpts = {
      ...opts,
      ...(normalized.bindings.length === 0 ? { interfaceBindings: undefined } : { interfaceBindings: normalized.bindings }),
    };
    this.store.txWithWorkflowSnapshots(
      [def, ...normalized.targets],
      () => this.createInstanceInTx(defName, def, id, createOpts),
    );
    this.fire({ type: 'instance', workflow: id, def: defName });
    this.fireSettled(id);
    return id;
  }

  /**
   * The transactional body of instance creation: persist the workflow row, seed
   * its declared inputs (validating any provided values), and settle. MUST run
   * inside a `store.tx()` — callers own the tx and the post-commit event firing.
   * Extracted from {@link createInstance} so the atomic child-provision path
   * ({@link provisionCallsChild}) can find-or-create a child and sync its inputs
   * under a single `BEGIN IMMEDIATE` without nesting transactions.
   */
  private createInstanceInTx(defName: string, def: WorkflowDef, id: string, opts: CreateOpts): void {
    // Root starts were fully resolved before SQLite; children inherit that
    // normalized set. Re-check only direct presence here so a statically-called
    // descendant can never be inserted without the interface it will need.
    this.assertDirectInterfaceBindings(defName, def, opts.interfaceBindings);
    // §28: pin this instance to the def it was created against — a snapshot
    // of the fully-expanded compiled def plus its content hash. Every new
    // instance is stamped; "no snapshot" is strictly a legacy-row
    // compatibility case (see defFor), never a choice made here.
    const wfData: {
      def: string; title?: string; params?: Record<string, string>;
      modifier?: string; interfaceBindings?: InterfaceCallBinding[];
      defSnapshot: WorkflowDef; defHash: string;
    } = { def: defName, defSnapshot: def, defHash: hashDef(def) };
    if (opts.title !== undefined) wfData.title = opts.title;
    if (opts.params !== undefined) wfData.params = opts.params;
    if (opts.interfaceBindings !== undefined) wfData.interfaceBindings = opts.interfaceBindings;
    // Validated against the SNAPSHOT being pinned on this same row, not
    // against a live re-resolution — the modifier and the vocabulary that
    // legitimizes it are stamped together. Later bound-artifact writes still
    // validate against this pinned vocabulary, even if the def is republished
    // with a different set.
    if (opts.modifier !== undefined) {
      const declared = def.modifiers ?? [];
      if (!declared.includes(opts.modifier)) {
        throw new ModifierRefusalError(defName, opts.modifier, declared);
      }
      wfData.modifier = opts.modifier;
    }
    this.store.insertWorkflow(id, wfData, opts.producedBy, opts.producedByInvocation);
    if (!opts.producedBy) this.store.insertAdmission(id);

    for (const input of def.inputs) {
      const provided = opts.provide?.[input.name];
      if (provided !== undefined && input.schema !== undefined) {
        const check = validateValue(input.schema, provided);
        if (!check.valid) {
          throw new SchemaRefusalError(input.name, check.issues);
        }
      }
      const seedGreen = !input.seedOwed || provided !== undefined;
      const a: ArtifactData = {
        workflow: id,
        path: input.name,
        producer: input.producer,
        acceptance: seedGreen ? 'green' : 'owed',
        version: seedGreen ? 1 : 0,
        reasons: [],
        judgmentRejects: 0,
        schemaRejects: 0,
      };
      if (provided !== undefined) a.value = provided;
      this.store.putArtifact(a);
    }
    this.settle(id, def);
  }

  /**
   * C2: atomic fresh-snapshot child provision for a `calls:` step — the
   * creation-side mirror of `publishCallsGreen`'s discipline. Find-or-create the
   * child AND synchronize every mapped child input, all inside ONE
   * `BEGIN IMMEDIATE`, from a parent snapshot RE-READ inside that same tx — never
   * from the caller's (STEP-1) snapshot. Because the write and every read it
   * depends on share one write lock, the committed seed/sync values are by
   * construction current at commit: "never regress a child input" needs no
   * version comparison — the fresh in-tx read IS the guard.
   *
   * This closes two reproduced cross-connection races the STEP-1 snapshot exposed:
   * (a) SPAWN — a child seeded from a stale parent value while a concurrent tick
   * advanced the gate; (b) RE-PROVISION — a stale parent value stamped backward
   * over a newer child input (version bumps, value regresses). `maintainCalls`'
   * pre-reads (gate readiness, `findChildByParent`, F2 fingerprint, depth) are now
   * OPTIMISTIC — they decide only WHETHER to attempt; this helper re-verifies
   * everything the write depends on in-tx.
   *
   * Returns `{ childId, created, provided }` — `created` true only when THIS call
   * inserted the child, `provided` the list of child inputs it actually re-wrote
   * (empty for a plain spawn, since a fresh seed already equals the fresh
   * snapshot). Events (`instance`, `commit`/`provide`, `settled`) and the child
   * cascade are the caller's responsibility, fired post-commit, matching the
   * pre-C2 per-action semantics. Returns `null` on a silent abort: the gate was
   * re-armed, or an F2 schema-reject debt landed, since the pre-read — "not yet"
   * state, next tick redoes the pass (publishCallsGreen discipline; no debt, no
   * events written).
   *
   * A `SchemaRefusalError` (a seed or re-provided parent value illegal per the
   * child's input schema) propagates out with the whole tx rolled back — no
   * orphan child row, no partial input sync — preserving the F2 contract; the
   * caller records it as a debt on the parent calls artifact.
   */
  private provisionCallsChild(
    parentWf: string,
    parentDef: WorkflowDef,
    step: StepDef,
    callsStem: string,
    gateStems: string[],
    now?: number,
  ): { childId: string; created: boolean; provided: string[]; clearedRejection?: boolean } | null {
    // B2: the gate fingerprint of the exact in-tx snapshot the seed/re-provide
    // validation ran against. Captured fresh inside `run()` so a retry re-reads
    // it; carried out on a `SchemaRefusalError` so `recordCallsSchemaReject` can
    // tell "gate unmoved since the failure" (stamp) from "a concurrent valid
    // gate advance landed" (discard). Pure computation over the already-fetched
    // `parentArts` — no extra in-tx store read (E2 busy_timeout GOTCHA-safe).
    let seenGateFp: Fingerprint | undefined;
    type ProvisionResult = { childId: string; created: boolean; provided: string[]; clearedRejection?: boolean } | null;
    const needsSnapshot = Symbol('needs-workflow-snapshot');
    let snapshotDef: WorkflowDef | undefined;
    let optimisticInterfaceBinding: InterfaceCallBinding | undefined;
    const namedExactLockKey = step.calls !== undefined && step.calls.includes('#') && parentDef.bundleDigest !== undefined
      ? parseVersionedCallTarget(step.calls, parseWorkflowCoordinate).coordinate
      : undefined;
    let verifiedParentPin: string | undefined;
    let invocation: InvocationBinding | undefined;
    const asLegacy = (b: InvocationBinding): InterfaceCallBinding => ({ interface: b.contract, target: b.selected.target, digest: b.selected.DefRef.bundleDigest, signature: b.selected.signature });

    // Interface targets are selected once, stored on the parent, and resolved by
    // exact digest BEFORE either the workflow-store guard or SQLite write lock.
    // The transaction below re-reads and compares the persisted selection.
    if (step.callsInterface !== undefined) {
      const parent = this.store.getWorkflow(parentWf);
      if (step.callsInterface.selection === 'invocation') {
        invocation = this.currentInvocation(parentWf, step);
        if (!invocation) return null;
      }
      const binding = invocation ? asLegacy(invocation) : parent?.interfaceBindings?.find((candidate) =>
        sameInterfaceClaim(candidate.interface, step.callsInterface!));
      if (binding === undefined) {
        throw new InterfaceCallPinError(
          step.callsInterface,
          '<missing>',
          'the parent workflow row has no matching immutable start-time binding',
        );
      }
      optimisticInterfaceBinding = binding;
      try {
        snapshotDef = this.resolveDef(binding.target, parentDef, binding.digest);
      } catch (error) {
        throw new InterfaceCallPinError(
          step.callsInterface,
          binding.target,
          `the exact digest-scoped target could not be resolved: ${(error as Error).message}`,
        );
      }
    }

    const transactionBody = (): ProvisionResult | typeof needsSnapshot => {
        if (!this.invocationCurrent(parentWf)) return null;
        if (invocation) {
          const freshStep = this.store.getWorkflow(parentWf)?.defSnapshot?.steps.find(s => s.produces[0]?.stem === callsStem);
          if (!freshStep || this.currentInvocation(parentWf, freshStep)?.id !== invocation.id) return null;
          if (this.callsAncestryDepth(parentWf) >= this.maxCallDepth) return null;
          if (!snapshotDef || snapshotDef.name !== invocation.selected.DefRef.workflowName) return null;
          const a = assessContract(invocation.contract, freshStep.callsInputs ?? {}, snapshotDef, this.store.getWorkflow(parentWf)?.interfaceBindings);
          if (a.kind !== 'eligible') return null;
        }
        // 1. FRESH parent snapshot — re-read inside the write lock; never trust
        //    the caller's STEP-1 map.
        const parentArts = this.artMap(parentWf);
        seenGateFp = computeFingerprint(parentArts, gateStems);

        // 2. Gate readiness against the fresh snapshot: a stem re-armed
        //    concurrently must stop provisioning (abort silent — STEP-1 semantics).
        if (!this.callsGateReady(parentArts, step)) return null;

        // 3. In-tx F2 guard: an F2 schema-reject debt that landed concurrently
        //    (rejected + gate fingerprint unmoved) must not be provisioned over — a
        //    moved gate falls through and retries (mirrors STEP 2's optimistic guard).
        //    Read the calls artifact from the SAME fresh in-tx `parentArts` snapshot
        //    (listArtifacts), not a separate `store.getArtifact` — one consistent
        //    read, and it avoids adding a parent-calls-artifact read inside the write
        //    lock (which STEP-6's cross-connection tests count).
        const parentCallsArt = parentArts.get(callsStem);
        let movedGateRejection = false;
        if (parentCallsArt?.acceptance === 'rejected') {
          const fp = computeFingerprint(parentArts, gateStems);
          if (deepEqual(fp, parentCallsArt.fingerprint ?? {})) return null;
          movedGateRejection = true;
        }

        // Re-read immutable instance state under the SAME BEGIN IMMEDIATE as the
        // gate, find-or-create, and input sync. Interface calls compare both the
        // stored selection and the already-loaded child's bundle digest here;
        // there is no resolver/catalog/filesystem access inside this boundary.
        const parentRow = this.store.getWorkflow(parentWf);
        if (parentRow === undefined) throw new Error(`no such workflow instance: ${parentWf}`);
        let target: string;
        if (step.callsInterface !== undefined) {
          const freshBinding = invocation ? asLegacy(invocation) : parentRow.interfaceBindings?.find((candidate) =>
            sameInterfaceClaim(candidate.interface, step.callsInterface!));
          if (freshBinding === undefined) {
            throw new InterfaceCallPinError(
              step.callsInterface,
              optimisticInterfaceBinding?.target ?? '<missing>',
              'the matching persisted binding disappeared before child provisioning',
            );
          }
          if (
            optimisticInterfaceBinding === undefined
            || freshBinding.target !== optimisticInterfaceBinding.target
            || freshBinding.digest !== optimisticInterfaceBinding.digest
          ) {
            throw new InterfaceCallPinError(
              step.callsInterface,
              freshBinding.target,
              `the persisted binding changed from ${optimisticInterfaceBinding?.target ?? '<missing>'}`
                + `@${optimisticInterfaceBinding?.digest ?? '<missing>'} to ${freshBinding.target}@${freshBinding.digest}`,
            );
          }
          if (snapshotDef === undefined) {
            throw new InterfaceCallPinError(step.callsInterface, freshBinding.target, 'no exact target was resolved before the write transaction');
          }
          if (snapshotDef.bundleDigest !== freshBinding.digest) {
            throw new InterfaceCallPinError(
              step.callsInterface,
              freshBinding.target,
              `the resolved definition carries bundle digest ${snapshotDef.bundleDigest ?? '<none>'}, expected ${freshBinding.digest}`,
            );
          }
          target = freshBinding.target;
        } else {
          target = step.calls!;
        }

        // 4. Find-or-create the child (in-tx check-then-insert — absorbs the old
        //    spawnChildIfAbsent guarantee, only its home moved).
        let child = this.currentCallsChild(parentWf, callsStem);
        let created = false;
        let childDef: WorkflowDef;
        let mappedInputs: Array<{ childInputName: string; value: Record<string, unknown> }> | undefined;
        if (!child) {
			// Resolve outside SQLite before any parent-pin comparison or child write.
			if (snapshotDef === undefined) return needsSnapshot;
		  if (namedExactLockKey !== undefined) {
		    const fresh = parentRow.defSnapshot;
		    if (
		      verifiedParentPin === undefined
		      || fresh === undefined
		      || fresh.bundleDigest !== parentDef.bundleDigest
		      || fresh.bundleLock?.[namedExactLockKey] !== verifiedParentPin
		      || fresh.steps.find((candidate) => candidate.name === step.name)?.calls !== step.calls
		    ) {
		      throw new CallsPinError(step.calls!, 'the persisted parent or its base-coordinate lock changed before child creation');
		    }
		  }
          const childId = randId('wf');
          // WS-6: resolve IN THE PARENT'S SCOPE. `parentDef` is the parent's own
          // §28 pin (defFor prefers `defSnapshot` over the live resolver), so a
          // bare `calls:` from a def installed out of a CAS bundle binds to that
          // same bundle's workflow — the version the parent was pinned against —
          // and not to whatever a later install happened to name the same thing.
			childDef = snapshotDef;
          // WS-6: concrete calls retain their existing authoring-time pin path.
          if (step.calls !== undefined) {
            const violation = callsPinViolation(parentDef, childDef, step.calls);
            if (violation !== undefined) throw new CallsPinError(step.calls, violation);
          }
          mappedInputs = this.resolveMappedChildInputs(parentArts, step);
          const seedProvide: Record<string, Record<string, unknown>> = {};
          for (const { childInputName, value } of mappedInputs) {
            seedProvide[childInputName] = value;
          }
          // createInstanceInTx validates the seed against the child input schema
          // and throws SchemaRefusalError (tx rolls back — no orphan child).
          const childOpts: CreateOpts = {
            producedBy: { parentWf, parentPath: callsStem },
            ...(invocation ? { producedByInvocation: invocation.id } : {}),
            provide: seedProvide,
          };
          if (parentRow.interfaceBindings !== undefined) {
            childOpts.interfaceBindings = parentRow.interfaceBindings;
          }
          try {
            this.createInstanceInTx(target, childDef, childId, childOpts);
          } catch (error) {
            if (error instanceof InterfaceBindingRefusalError) {
              const missingClaim: WorkflowInterfaceClaim = {
                name: error.interfaceName ?? '<unknown>',
                version: error.interfaceVersion ?? '<unknown>',
              };
              throw new InterfaceCallPinError(missingClaim, target, error.detail);
            }
            throw error;
          }
          child = this.store.getWorkflow(childId)!;
          created = true;
        } else {
          // §28: read the existing child per its own pinned snapshot.
          childDef = this.defFor(child.id);
          if (step.callsInterface !== undefined) {
            const expectedDigest = optimisticInterfaceBinding!.digest;
            if (child.def !== target || childDef.bundleDigest !== expectedDigest) {
              throw new InterfaceCallPinError(
                step.callsInterface,
                target,
                `existing child is '${child.def}' at digest ${childDef.bundleDigest ?? '<none>'}, expected '${target}' at ${expectedDigest}`,
              );
            }
          }
        }

        // 5. Synchronize EVERY mapped child input from the SAME fresh snapshot.
        //    A freshly-seeded child already equals the snapshot, so its inputs
        //    no-op here (no spurious provide for a plain spawn). This is the exact
        //    body of `provideInput`, inlined so it shares this tx (store.tx forbids
        //    re-entrancy) — behavior identical, all-or-nothing on refusal.
        const resolvedInputs = mappedInputs ?? this.resolveMappedChildInputs(parentArts, step);
        const childArts = this.artMap(child.id);
        const provided: string[] = [];
        for (const { childInputName, value } of resolvedInputs) {
          const childArt = childArts.get(childInputName);
          if (!childArt) throw new Error(`no such input artifact: ${childInputName}`);
          if (deepEqual(value, childArt.value)) continue; // already current
          const inputDef = childDef.inputs.find((i) => i.name === childInputName);
          if (inputDef?.schema !== undefined) {
            const check = validateValue(inputDef.schema, value);
            if (!check.valid) throw new SchemaRefusalError(childInputName, check.issues);
          }
          this.store.putArtifact({
            ...childArt,
            acceptance: 'green',
            version: childArt.version + 1,
            value,
          });
          provided.push(childInputName);
        }

        // 6. Settle the child if we wrote anything (matches createInstanceInTx /
        //    provideInput). A fresh spawn already settled inside createInstanceInTx;
        //    re-settling is a cheap fixpoint no-op.
        if (created || provided.length > 0) this.settle(child.id, childDef, now);

        // 7. If a prior gate rejection (schema or projection refusal) stood on a
        //    moved gate and provisioning just succeeded against the fresh gate,
        //    reopen the parent calls artifact to `owed` so STEP 6 and deep ticks
        //    can immediately drive/publish the child without manual `retry`.
        let clearedRejection = false;
        if (movedGateRejection && parentCallsArt) {
          this.store.putArtifact({
            ...parentCallsArt,
            acceptance: 'owed',
            reasons: [
              ...parentCallsArt.reasons,
              reason('retry', 'structural', 'engine', 'calls gate moved to valid value', parentCallsArt.version),
            ],
          });
          this.settle(parentWf, parentDef, now);
          clearedRejection = true;
        }

        return { childId: child.id, created, provided, ...(clearedRejection ? { clearedRejection: true } : {}) };
    };
    const transact = (): ProvisionResult | typeof needsSnapshot => snapshotDef === undefined
      ? this.store.tx(transactionBody)
      : this.store.txWithWorkflowSnapshots(snapshotDef, transactionBody, () => {
	if (invocation && !this.verifyInvocationDefinition(snapshotDef!, invocation.selected.target)) snapshotDef = undefined;
      });
    const run = (): ProvisionResult => {
      let result = transact();
      if (result !== needsSnapshot) return result;
      // Resolve optimistically outside both locks. The snapshot guard then
      // revalidates this CAS provenance under add.lock before SQLite begins.
      if (namedExactLockKey !== undefined) {
		if (this.readVerifiedBundleLock === undefined) {
		  throw new CallsPinError(step.calls!, 'no verified parent bundle lock reader is configured');
		}
		try {
		  verifiedParentPin = this.readVerifiedBundleLock(parentDef.bundleDigest!)[namedExactLockKey];
		} catch (error) {
		  throw new CallsPinError(step.calls!, `the parent bundle could not be verified: ${(error as Error).message}`);
		}
		if (verifiedParentPin === undefined || parentDef.bundleLock?.[namedExactLockKey] !== verifiedParentPin) {
		  throw new CallsPinError(step.calls!, `the persisted base-coordinate lock differs from the verified parent bundle for ${namedExactLockKey}`);
		}
      }
      snapshotDef = this.resolveDef(step.calls!, parentDef);
      result = transact();
      if (result === needsSnapshot) throw new Error('internal error: guarded child provision requested no snapshot');
      return result;
    };

    try {
      return run();
    } catch (err) {
      // UNIQUE-index backstop for any future concurrent writer not serialized by
      // BEGIN IMMEDIATE: the whole failed tx rolled back, so a single retry finds
      // the winner in-tx and syncs its inputs. Unreachable under node:sqlite's
      // synchronous, write-lock-serialized connections, but cheap and correct.
      if (
        err instanceof Error &&
        /UNIQUE constraint failed: workflow\.produced_by_wf/.test(err.message)
      ) {
        return run();
      }
      // B2: tag a child-input schema or projection refusal with the gate fingerprint
      // the failed provisioning actually saw, so the recorder can discard it if the
      // gate has since moved to a valid value on another connection.
      if (err instanceof SchemaRefusalError || err instanceof CallsProjectionError) {
        err.gateFingerprint = seenGateFp;
      }
      throw err;
    }
  }

  private pinnedRef(workflow: string): DefRef | null {
    const def = this.store.getWorkflow(workflow)?.defSnapshot;
    return def?.bundleDigest ? { bundleDigest: def.bundleDigest, workflowName: def.name } : null;
  }
  private selectionEvidence(workflow: string, step: StepDef): { evidence: InvocationEvidence[]; paths: string[] } {
    const evidence: InvocationEvidence[] = [], paths: string[] = [];
    for (const [childInput, binding] of Object.entries(step.callsInputs ?? {}).sort()) {
      const parentPath = callsInputStem(binding);
      const a = this.store.getArtifactEvidence(workflow, parentPath);
      if (!isGreen(a) || !a || !jsonOnly(a.value)) {
        paths.push(parentPath);
        continue;
      }
      const res = resolveCallsInputValue(binding, a.value);
      if (!res.ok || !jsonOnly(res.value)) {
        paths.push(parentPath);
        continue;
      }
      evidence.push({ childInput, parentPath, version: a.version, value: res.value });
    }
    return { evidence, paths: [...new Set(paths)].sort() };
  }
  private currentInvocationKey(workflow: string, step: StepDef): InvocationKey | undefined {
    const parentDefRef = this.pinnedRef(workflow);
    const { evidence, paths } = this.selectionEvidence(workflow, step);
    if (!parentDefRef || paths.length || step.callsInterface?.selection !== 'invocation') return undefined;
    return { parentWorkflow: workflow, parentDefRef, callPath: step.produces[0]!.stem, evidenceDigest: evidenceDigest(evidence) };
  }
  private currentInvocation(workflow: string, step: StepDef): InvocationBinding | undefined {
    const key = this.currentInvocationKey(workflow, step);
    if (!key) return undefined;
    const a = this.store.getAdmission(this.store.rootWorkflow(workflow));
    if (!a?.active) return undefined;
    const b = this.store.findInvocation(key);
    if (!b || b.admission.epoch !== a.epoch || b.policyDigest !== valueDigestHex(step.callsInterface?.selection === 'invocation' ? step.callsInterface.policy : null)) return undefined;
    return b;
  }
  private currentCallsChild(workflow: string, callPath: string): WorkflowRow | undefined {
    const step = this.store.getWorkflow(workflow)?.defSnapshot?.steps.find(s => isCallStep(s) && s.produces[0]?.stem === callPath);
    if (step?.callsInterface?.selection !== 'invocation') return this.store.findChildByParent(workflow, callPath);
    const b = this.currentInvocation(workflow, step);
    if (!b) return undefined;
    const child = this.store.findChildByInvocation(b.id);
    if (!child || child.def !== b.selected.target || valueDigestHex(this.pinnedRef(child.id)) !== valueDigestHex(b.selected.DefRef)) return undefined;
    return child;
  }
  /** Checks every invocation ancestor, including direct ticks on a historical child. No I/O beyond SQLite. */
  private invocationCurrent(workflow: string): boolean {
    const admission = this.store.getAdmission(this.store.rootWorkflow(workflow));
    if (admission && !admission.active) return false;
    let row = this.store.getWorkflow(workflow);
    while (row?.producedBy) {
      if (row.producedByInvocation && this.currentCallsChild(row.producedBy.parentWf, row.producedBy.parentPath)?.id !== row.id) return false;
      row = this.store.getWorkflow(row.producedBy.parentWf);
    }
    return true;
  }
  private assessCandidate(candidate: InvocationCandidate, parent: WorkflowDef, step: StepDef,
    bindings: readonly InterfaceCallBinding[] | undefined): { assessment: CandidateAssessment; def?: WorkflowDef } {
    if (!validCandidate(candidate)) return { assessment: { kind: 'invalid', code: 'malformed-ref' } };
    let def: WorkflowDef;
    try { def = this.resolveDef(candidate.target, parent, candidate.DefRef.bundleDigest); }
    catch { return { assessment: { kind: 'invalid', code: 'unresolved' } }; }
    if (def.bundleDigest !== candidate.DefRef.bundleDigest) return { assessment: { kind: 'invalid', code: 'digest-mismatch' } };
    if (def.name !== candidate.DefRef.workflowName) return { assessment: { kind: 'invalid', code: 'name-mismatch' } };
    if (!this.verifyInvocationDefinition(def, candidate.target)) return { assessment: { kind: 'invalid', code: 'unresolved' } };
    if (step.callsInterface?.selection !== 'invocation') throw new Error('expected invocation call');
    return { def, assessment: assessContract(step.callsInterface, step.callsInputs ?? {}, def, bindings) };
  }
  decisionSnapshot(workflow: string, callPath: string, candidates: unknown): DecisionSnapshotResult {
    return this.store.readTx(() => this.readDecisionSnapshot(workflow, callPath, candidates));
  }
  private readDecisionSnapshot(workflow: string, callPath: string, candidates: unknown): DecisionSnapshotResult {
    const row = this.store.getWorkflow(workflow);
    if (!row) return { kind: 'workflow-missing' };
    const parent = row.defSnapshot;
    const step = (parent ?? this.defFor(workflow)).steps.find(s => s.produces.some(p => p.stem === callPath));
    if (!step) return { kind: 'call-missing' };
    if (step.callsInterface?.selection !== 'invocation') return { kind: 'not-invocation-call' };
    const ref = this.pinnedRef(workflow);
    if (!parent || !ref) return { kind: 'parent-unverified' };
    let verified: WorkflowDef;
    try { verified = this.resolveDef(row.def, parent, ref.bundleDigest); }
    catch { return { kind: 'parent-unverified' }; }
    if (!this.verifyInvocationDefinition(verified) || valueDigestHex(verified) !== valueDigestHex(parent)) return { kind: 'parent-unverified' };
    const admission = this.store.getAdmission(this.store.rootWorkflow(workflow));
    if (!admission) return { kind: 'admission-unmanaged' };
    if (!admission.active) return { kind: 'canceled', epoch: admission.epoch };
    const { evidence, paths } = this.selectionEvidence(workflow, step);
    if (paths.length) return { kind: 'evidence-not-ready', paths };
    const key: InvocationKey = { parentWorkflow: workflow, parentDefRef: ref, callPath, evidenceDigest: evidenceDigest(evidence) };
    const existing = this.store.findInvocation(key);
    if (existing) return { kind: 'already-bound', binding: existing };
    if (!Array.isArray(candidates)) return { kind: 'invalid-candidate-set', code: 'not-array' };
    if (candidates.some(c => !record(c) || !jsonOnly(c))) return { kind: 'invalid-candidate-set', code: 'not-object' };
    if (new Set(candidates.map(c => valueDigestHex(c))).size !== candidates.length) return { kind: 'invalid-candidate-set', code: 'duplicate' };
    const assessed: AssessedCandidate[] = candidates.map(candidate => ({ candidate,
      assessment: this.assessCandidate(candidate, parent, step, row.interfaceBindings).assessment }));
    return { kind: 'ready', snapshot: structuredClone({ key, contract: step.callsInterface, policyDigest: valueDigestHex(step.callsInterface.policy),
      evidence, candidates: assessed, candidateSetDigest: candidateSetDigest(assessed),
      admission: { rootWorkflow: admission.rootWorkflow, epoch: admission.epoch } }) };
  }
  applyChoice(snapshot: DecisionSnapshot, selected: InvocationCandidate): ApplyChoiceResult {
    if (!validSnapshot(snapshot) || !validCandidate(selected)) return { kind: 'invalid-decision', code: 'shape-or-digest' };
    // Resolve exact bytes before CAS/GC then SQLite; no filesystem/provider calls in the transaction.
    const row = this.store.getWorkflow(snapshot.key.parentWorkflow);
    const rootWorkflow = row ? this.store.rootWorkflow(row.id) : snapshot.admission.rootWorkflow;
    if (row && rootWorkflow !== snapshot.admission.rootWorkflow) return { kind: 'invalid-decision', code: 'root' };
    const parent = row?.defSnapshot;
    const step = parent?.steps.find(s => s.produces[0]?.stem === snapshot.key.callPath);
    let verifiedParent: WorkflowDef | undefined;
    if (row && parent?.bundleDigest) {
      try { verifiedParent = this.resolveDef(row.def, parent, parent.bundleDigest); } catch { /* fresh transaction reports stale parent */ }
      if (verifiedParent && !this.verifyInvocationDefinition(verifiedParent)) verifiedParent = undefined;
    }
    const resolved = parent && step?.callsInterface?.selection === 'invocation'
      ? this.assessCandidate(selected, parent, step, row?.interfaceBindings) : undefined;
    const tx = (): ApplyChoiceResult => {
      const admission = this.store.getAdmission(rootWorkflow);
      if (!admission) return { kind: 'admission-unmanaged' };
      if (!admission.active || admission.epoch !== snapshot.admission.epoch) return { kind: 'canceled', epoch: admission.epoch };
      const fresh = this.store.getWorkflow(snapshot.key.parentWorkflow);
      const actual = this.pinnedRef(snapshot.key.parentWorkflow);
      const freshStep = fresh?.defSnapshot?.steps.find(s => s.produces[0]?.stem === snapshot.key.callPath);
      if (!actual || valueDigestHex(actual) !== valueDigestHex(snapshot.key.parentDefRef) || freshStep?.callsInterface?.selection !== 'invocation') {
        return { kind: 'stale-parent', expected: snapshot.key.parentDefRef, actual };
      }
      if (this.store.rootWorkflow(fresh!.id) !== snapshot.admission.rootWorkflow) return { kind: 'invalid-decision', code: 'root' };
      if (!this.invocationCurrent(fresh!.id)) return { kind: 'stale-parent', expected: snapshot.key.parentDefRef, actual: null };
      const policyDigest = valueDigestHex(freshStep.callsInterface.policy);
      if (policyDigest !== snapshot.policyDigest) return { kind: 'stale-policy', expected: snapshot.policyDigest, actual: policyDigest };
      if (valueDigestHex(freshStep.callsInterface) !== valueDigestHex(snapshot.contract)) return { kind: 'invalid-decision', code: 'contract' };
      if (!verifiedParent || valueDigestHex(verifiedParent) !== valueDigestHex(fresh!.defSnapshot)) return { kind: 'invalid-decision', code: 'parent-authority' };
      const e = this.selectionEvidence(fresh!.id, freshStep), digest = e.paths.length ? null : evidenceDigest(e.evidence);
      if (digest !== snapshot.key.evidenceDigest) return { kind: 'stale-evidence', expected: snapshot.key.evidenceDigest, actual: digest };
      const offered = snapshot.candidates.find(c => valueDigestHex(c.candidate) === valueDigestHex(selected));
      if (!offered) return { kind: 'candidate-missing', selected };
      const a = resolved?.assessment ?? { kind: 'invalid' as const, code: 'unresolved' as const };
      for (const assessment of [offered.assessment, a]) {
        if (assessment.kind === 'invalid') return { kind: 'candidate-invalid', selected, code: assessment.code };
      }
      for (const assessment of [offered.assessment, a]) {
        if (assessment.kind === 'ineligible') return { kind: 'candidate-ineligible', selected, code: assessment.code };
      }
      const freshAssessment = assessContract(freshStep.callsInterface, freshStep.callsInputs ?? {}, resolved!.def!, fresh!.interfaceBindings);
      if (freshAssessment.kind === 'ineligible') return { kind: 'candidate-ineligible', selected, code: freshAssessment.code };
      if (this.callsAncestryDepth(fresh!.id) >= this.maxCallDepth) return { kind: 'depth-exceeded' };
      let ancestor = fresh;
      while (ancestor) {
        if (valueDigestHex(this.pinnedRef(ancestor.id)) === valueDigestHex(selected.DefRef)) return { kind: 'cycle-detected' };
        ancestor = ancestor.producedBy ? this.store.getWorkflow(ancestor.producedBy.parentWf) : undefined;
      }
      const body = { ...snapshot, selected: { ...selected, signature: snapshot.contract.signature } };
      const binding: InvocationBinding = { ...body, id: invocationId(body) };
      const existing = this.store.findInvocation(snapshot.key);
      if (existing) return existing.id === binding.id ? { kind: 'replayed', binding: existing } : { kind: 'divergent-race', existing };
      this.store.insertInvocation(binding, resolved!.def!);
      return { kind: 'bound', binding };
    };
    return resolved?.def ? this.store.txWithWorkflowSnapshots([resolved.def, ...(verifiedParent ? [verifiedParent] : [])], tx, () => {
      if (!this.verifyInvocationDefinition(resolved.def!, selected.target)) resolved.assessment = { kind: 'invalid', code: 'unresolved' };
      if (verifiedParent && !this.verifyInvocationDefinition(verifiedParent)) verifiedParent = undefined;
    }) : this.store.tx(tx);
  }
  /** Trusted local Store/CAS seam for a command executor. Never serialize this capability. */
  invocationBindingSource(): InvocationBindingSource {
    return { read: key => this.readInvocationReceipt(key) };
  }
  private readInvocationReceipt(key: InvocationRelayKey): VerifiedInvocationReceipt | undefined {
    const parent = this.store.getWorkflow(key.parentWorkflow);
    if (!parent || valueDigestHex(this.pinnedRef(parent.id)) !== valueDigestHex(key.parentDefRef)) return undefined;
    const step = parent.defSnapshot?.steps.find(s => s.produces[0]?.stem === key.callPath);
    if (!step || step.callsInterface?.selection !== 'invocation') return undefined;
    const binding = this.currentInvocation(parent.id, step);
    if (!binding) return undefined;
    const child = this.store.findChildByInvocation(binding.id);
    if (!child) return undefined;
    const parentDef = this.resolveDef(parent.def, parent.defSnapshot, key.parentDefRef.bundleDigest);
    const childDef = this.resolveDef(binding.selected.target, parentDef, binding.selected.DefRef.bundleDigest);
    if (!this.verifyInvocationDefinition(parentDef) || !this.verifyInvocationDefinition(childDef, binding.selected.target)
      || valueDigestHex(parentDef) !== valueDigestHex(parent.defSnapshot)
      || valueDigestHex(childDef) !== valueDigestHex(child.defSnapshot)) return undefined;
    return this.withInvocationDefinitions([parentDef, childDef], () => this.store.readTx(() => {
      if (!this.invocationCurrent(parent.id) || this.currentInvocation(parent.id, step)?.id !== binding.id) return undefined;
      const currentChild = this.store.findChildByInvocation(binding.id);
      if (currentChild?.id !== child.id || valueDigestHex(currentChild.defSnapshot) !== valueDigestHex(childDef)) return undefined;
      const freshParent = this.store.getWorkflow(parent.id);
      if (valueDigestHex(freshParent?.defSnapshot) !== valueDigestHex(parentDef)) return undefined;
      const artifact = this.store.getArtifact(parent.id, key.callPath);
      const outcome = childDef.outputs?.[0];
      if (!outcome) return undefined;
      const childArts = this.artMap(child.id), childArtifact = childArts.get(outcome);
      if (!isGreen(artifact) || artifact?.version !== key.parentArtifactVersion || !isGreen(childArtifact)
        || childArtifact?.value === undefined || !workflowDone(childDef, childArts)
        || !artifact.fingerprint?.[`__invocation_${binding.id}__`]
        || artifact.fingerprint[Engine.CHILD_OUTCOME_PIN_KEY] !== childArtifact.version
        || !deepEqual(artifact.value, childArtifact.value)) return undefined;
      const receipt = { invocationId: binding.id, parentDefRef: key.parentDefRef, callPath: key.callPath,
        evidenceDigest: binding.key.evidenceDigest, parentArtifactVersion: artifact.version, childWorkflow: child.id,
        childDefRef: binding.selected.DefRef, childOutcome: outcome, childOutcomeVersion: childArtifact.version };
      return { receipt, receiptDigest: valueDigestHex(receipt) };
    }));
  }

  cancelRun(workflow: string): { admission: ReturnType<Store['getAdmission']>; cleanup: Array<{ workflow: string; steps: StepDef[] }> } {
    return this.store.tx(() => {
      const root = this.store.rootWorkflow(workflow);
      const admission = this.store.revokeAdmission(root);
      const cleanup = this.store.listWorkflows().filter(w => this.store.rootWorkflow(w.id) === root)
        .map(w => ({ workflow: w.id, steps: w.defSnapshot ? cancelCleanupSteps(w.defSnapshot) : [] }));
      for (const frame of cleanup) this.store.releaseDispatchRuns(frame.workflow);
      return { admission, cleanup };
    });
  }
  invocationStatus(workflow: string, callPath: string): InvocationStatus {
    const step = this.store.getWorkflow(workflow)?.defSnapshot?.steps.find(s => s.produces[0]?.stem === callPath);
    const binding = step ? this.currentInvocation(workflow, step) : undefined;
    if (binding) {
      const child = this.store.findChildByInvocation(binding.id);
      return { kind: 'bound', binding, ...(child ? { childWorkflow: child.id } : {}) };
    }
    return { kind: this.store.listInvocations(workflow).some(b => b.key.callPath === callPath) ? 'stale' : 'unresolved' };
  }

  /** A human/external producer supplies (greens) an owed input. */
  provideInput(workflow: string, name: string, value: Record<string, unknown>): void {
    const def = this.defFor(workflow);
    const inputDef = def.inputs.find((i) => i.name === name);
    this.store.tx(() => {
      const art = this.store.getArtifact(workflow, name);
      if (!art) throw new Error(`no such input artifact: ${name}`);
      // §18: validate inside the tx (as `createInstance` does) so the value is
      // checked against — and committed atomically with — the state the write
      // sees, with no window where a concurrent mutation could intervene.
      if (inputDef?.schema !== undefined) {
        const check = validateValue(inputDef.schema, value);
        if (!check.valid) {
          throw new SchemaRefusalError(name, check.issues);
        }
      }
      this.store.putArtifact({
        ...art,
        acceptance: 'green',
        version: art.version + 1,
        value,
      });
      this.settle(workflow, def);
    });
    this.fire({ type: 'commit', workflow, path: name, action: 'provide' });
    this.fireSettled(workflow);
    // M2B cascade-up: re-run calls: child maintenance so a newly-provided input
    // is immediately re-provided to any child that maps from it (no extra tick needed).
    // Outside the tx — same contract as tick's maintainCalls call at line 417.
    this.maintainCalls(workflow, def);
  }

  /**
   * §28: re-pin `workflow` to the CURRENTLY-LOADED def for its name — re-
   * snapshot + re-hash, overwriting the stored pin — then settle() so any new
   * debts introduced by the updated shape (e.g. a newly added required input,
   * a renamed producer) materialize immediately as a deliberate act, not a
   * surprise on the next unrelated verb call. This is the explicit opt-in to
   * re-wire an in-flight instance onto new def content; contrast defFor's
   * silent, unconditional pin-preservation.
   */
  adopt(workflow: string): { workflow: string; defHash: string; previousHash?: string } {
    const wf = this.store.getWorkflow(workflow);
    if (!wf) throw new Error(`no such workflow instance: ${workflow}`);
    // Intentional and correct: adopt is precisely the one place that MUST
    // read the live current def, bypassing the pin, because re-pinning IS
    // the point. If wf.def no longer resolves, let resolveDef throw
    // naturally — adopting onto a def that's gone is a genuine error, unlike
    // status's drift check which tolerates it.
    const freshDef = this.resolveDef(wf.def);
    if (wf.producedByInvocation) {
      const binding = this.store.getInvocation(wf.producedByInvocation);
      if (!binding || freshDef.bundleDigest !== binding.selected.DefRef.bundleDigest || freshDef.name !== binding.selected.DefRef.workflowName) {
        throw new Error('cannot adopt an invocation child away from its immutable exact selection');
      }
    }
    const newHash = hashDef(freshDef);
    const previousHash = wf.defHash;
    this.store.txWithWorkflowSnapshots(freshDef, () => {
      this.store.repinWorkflowDef(workflow, freshDef, newHash);
      this.settle(workflow, freshDef);
    });
    this.fireSettled(workflow);
    return previousHash !== undefined
      ? { workflow, defHash: newHash, previousHash }
      : { workflow, defHash: newHash };
  }

  // ---- Mode 2 calls: child-instance management --------------------------------

  /**
   * F4: the synthetic fingerprint key a `calls:` artifact uses to pin its
   * fingerprint to the child outcome's version. A calls: step declares
   * `consumes: []` (§ M2B), so its produce's fingerprint would otherwise never
   * see the child outcome (which lives in another instance entirely) — this
   * key is how that pin rides inside the same `Fingerprint` map alongside the
   * gate stems, without colliding with any real parent artifact path (gate
   * stems are bare names; this key is namespaced and reserved).
   */
  private static readonly CHILD_OUTCOME_PIN_KEY = '__child_outcome_version__';

  /**
   * F4: the single verdict-time helper that computes "what child-outcome
   * version is this calls: artifact currently resting on" for reject
   * propagation and human skip. STEP 6 publication reads and stamps the version
   * from its authoritative in-transaction snapshot instead. Returns undefined
   * if no child has ever been spawned (nothing to pin to).
   */
  private childOutcomePin(parentWf: string, callsPath: string): number | undefined {
    const child = this.currentCallsChild(parentWf, callsPath);
    if (!child) return undefined;
    const childDef = this.defFor(child.id);
    const childOutcomeStem = childDef.outputs![0]!;
    const childArts = this.artMap(child.id);
    const childOutcomeArt = childArts.get(childOutcomeStem);
    return childOutcomeArt?.version ?? -1;
  }

  /**
   * F2: record a child input-schema refusal (from STEP 3 spawn or STEP 5
   * re-provide) as a debt on the PARENT calls artifact — same shape as
   * green()'s schema-reject branch (acceptance: 'rejected', schemaRejects+1,
   * a 'validation' reasons entry naming the child input and the schema
   * issues) — so the tick can proceed instead of throwing, and the parent
   * calls artifact surfaces as a stallable debt (maxSchemaFailures/retry).
   * Stamps the current gate fingerprint on the rejected artifact so the
   * STEP-2 guard can tell "gate unmoved, don't re-attempt" from "gate moved,
   * worth retrying" on the next tick.
   *
   * B2 (snapshot-consistent recording): `seenGateFp` is the gate fingerprint of
   * the exact snapshot the failed validation saw (carried on the
   * `SchemaRefusalError`). Inside the recording tx we recompute the CURRENT gate
   * fingerprint and compare:
   * - equal → the gate has not moved since the failure: stamp the rejection.
   * - not equal → a concurrent VALID gate advance landed between the validation
   *   and here: DISCARD the now-obsolete refusal (write nothing). Stamping it
   *   would freeze the valid update as `rejected` because the STEP-2 F2 guard
   *   would then read "gate unmoved, don't retry".
   * - `seenGateFp` undefined (defensive; the sole call site always carries one)
   *   → legacy stamp-fresh behavior.
   * Returns true only when it actually stamped, so the caller fires the
   * schema-rejected / settled events only on a real write (a discarded refusal
   * is silent — abort discipline, mirroring `publishCallsGreen`).
   */
  private recordCallsSchemaReject(
    parentWf: string,
    def: WorkflowDef,
    callsStem: string,
    gateStems: string[],
    err: SchemaRefusalError,
    seenGateFp: Fingerprint | undefined,
    now?: number,
  ): boolean {
    const text = `child input '${err.inputName}' failed schema: ${summarizeIssues(err.issues)}`;
    return this.store.tx(() => {
      const art = this.store.getArtifact(parentWf, callsStem);
      if (!art) return false; // not yet materialized by pendingOwed — nothing to stamp
      const gateArts = this.artMap(parentWf);
      const fp = computeFingerprint(gateArts, gateStems);
      // B2: gate moved to a different value since the validation failed → the
      // refusal is stale; discard it and let the concurrent valid update proceed.
      if (seenGateFp !== undefined && !deepEqual(fp, seenGateFp)) return false;
      this.store.putArtifact({
        ...art,
        acceptance: 'rejected',
        schemaRejects: art.schemaRejects + 1,
        fingerprint: fp,
        reasons: [...art.reasons, reason('schema-reject', 'validation', 'engine', text, art.version)],
      });
      this.settle(parentWf, def, now);
      return true;
    });
  }

  /**
   * Record a `calls:` / `callsInterface:` input projection refusal as structural
   * debt on the parent calls artifact, guarded by B2 carry-and-compare so a
   * concurrent valid gate advance discards stale refusals without stamping.
   * Unlike `recordCallsSchemaReject`, this does not increment `schemaRejects`.
   */
  private recordCallsProjectionReject(
    parentWf: string,
    def: WorkflowDef,
    callsStem: string,
    gateStems: string[],
    err: CallsProjectionError,
    seenGateFp: Fingerprint | undefined,
    now?: number,
  ): boolean {
    const text = err.message;
    return this.store.tx(() => {
      const art = this.store.getArtifact(parentWf, callsStem);
      if (!art) return false;
      const gateArts = this.artMap(parentWf);
      const fp = computeFingerprint(gateArts, gateStems);
      if (seenGateFp !== undefined && !deepEqual(fp, seenGateFp)) return false;
      this.store.putArtifact({
        ...art,
        acceptance: 'rejected',
        fingerprint: fp,
        reasons: [...art.reasons, reason('reject', 'structural', 'engine', text, art.version)],
      });
      this.settle(parentWf, def, now);
      return true;
    });
  }

  /**
   * REL-4: the `calls:` ancestry depth of an instance — how many `producedBy`
   * parent links separate it from the root of its composed tree. A root
   * instance (no `producedBy`) is depth 0; a child spawned by the root is
   * depth 1; and so on. O(depth) — walks the parent chain, which is exactly the
   * tree the spawn bound is protecting, so it only runs on an actual spawn.
   */
  private callsAncestryDepth(workflow: string): number {
    let depth = 0;
    let cur = this.store.getWorkflow(workflow);
    while (cur?.producedBy) {
      depth++;
      cur = this.store.getWorkflow(cur.producedBy.parentWf);
    }
    return depth;
  }

  /**
   * REL-4: record a `calls:` depth-limit refusal as a debt on the PARENT calls
   * artifact — same clean-stop mechanism as `recordCallsSchemaReject` (mark it
   * `rejected`, stamp the current gate fingerprint so the STEP-2 F2 guard skips
   * re-attempts on later ticks), but the reason is a plain structural rejection,
   * NOT a schema failure: it does not touch `schemaRejects` (that counter gates
   * `maxSchemaFailures` and means something specific). The message is actionable
   * — a depth-limit trip almost always means a `calls:` cycle in the def set
   * bypassed load-time validation (a hand-wired resolver construction validation
   * cannot see); raising `maxCallDepth` is only correct when the depth is truly
   * intentional. Stopping here — instead of spawning — is what prevents the
   * unbounded row creation + stack overflow REL-4 describes.
   *
   * B2 asymmetry (deliberate, NOT an oversight): unlike `recordCallsSchemaReject`
   * this recorder is NOT exposed to the wrong-snapshot race, so it needs no
   * carry-and-compare guard. A depth refusal's validity does not depend on the
   * gate snapshot: `callsAncestryDepth` walks the immutable `producedBy` chain and
   * `maxCallDepth` is fixed, so a refusal decided at time T stays valid at
   * recording time regardless of concurrent gate movement — and if a moved-gate
   * re-attempt were somehow blocked, it would deterministically re-trip the same
   * depth refusal anyway (identical outcome, no lost valid update to strand).
   */
  private recordCallsDepthReject(
    parentWf: string,
    def: WorkflowDef,
    callsStem: string,
    gateStems: string[],
    childDefName: string,
    now?: number,
  ): void {
    const text = `calls depth limit reached (maxCallDepth=${this.maxCallDepth}) spawning '${childDefName}': `
      + `this usually means a calls: cycle in the definition set bypassed load-time validation; `
      + `raise maxCallDepth via Engine opts only if this depth is intentional`;
    this.store.tx(() => {
      const art = this.store.getArtifact(parentWf, callsStem);
      if (!art) return; // not yet materialized by pendingOwed — nothing to stamp
      const gateArts = this.artMap(parentWf);
      const fp = computeFingerprint(gateArts, gateStems);
      this.store.putArtifact({
        ...art,
        acceptance: 'rejected',
        fingerprint: fp,
        reasons: [...art.reasons, reason('reject', 'structural', 'engine', text, art.version)],
      });
      this.settle(parentWf, def, now);
    });
    this.fire({ type: 'commit', workflow: parentWf, path: callsStem, action: 'reject' });
    this.fireSettled(parentWf);
  }

  /**
   * WS-6: record a `calls:` PIN violation as a debt on the PARENT calls
   * artifact. Same clean-stop mechanism as `recordCallsDepthReject` — mark the
   * artifact `rejected` and stamp the current gate fingerprint so the STEP-2 F2
   * guard skips re-attempts instead of crash-looping the same refusal every
   * tick — with a different, actionable message.
   *
   * Kept as its OWN recorder rather than folded into `recordCallsDepthReject`:
   * the two refusals differ in what they mean (a depth trip says the definition
   * set has a cycle that bypassed load-time validation; a pin violation says the
   * installed store no longer holds the version this parent was pinned against)
   * and therefore in what an operator should do next. Merging them into one
   * parameterized recorder would blur exactly the distinction the message exists
   * to carry.
   *
   * Like the depth recorder, this one needs NO carry-and-compare gate guard: a
   * pin violation is decided from immutable provenance (the parent's §28 pinned
   * snapshot and the resolved child's bundle digest), not from the gate
   * snapshot, so a refusal decided at time T stays valid at recording time no
   * matter what moved concurrently.
   */
  private recordCallsDigestReject(
    parentWf: string,
    def: WorkflowDef,
    callsStem: string,
    gateStems: string[],
    err: CallsPinError,
    now?: number,
  ): void {
    const text = `calls target '${err.target}' failed its pin check: ${err.detail}; `
      + `the parent is pinned to the definition it was created against (§28), so this spawn was refused rather than `
      + `run a different workflow body than the one that was pinned — reinstall the pinned bundle, or start a new `
      + `parent instance against the current one`;
    this.store.tx(() => {
      const art = this.store.getArtifact(parentWf, callsStem);
      if (!art) return; // not yet materialized by pendingOwed — nothing to stamp
      const gateArts = this.artMap(parentWf);
      const fp = computeFingerprint(gateArts, gateStems);
      this.store.putArtifact({
        ...art,
        acceptance: 'rejected',
        fingerprint: fp,
        reasons: [...art.reasons, reason('reject', 'structural', 'engine', text, art.version)],
      });
      this.settle(parentWf, def, now);
    });
    this.fire({ type: 'commit', workflow: parentWf, path: callsStem, action: 'reject' });
    this.fireSettled(parentWf);
  }

  /** Persist one interface-binding/pin refusal with the unchanged-gate guard. */
  private recordInterfaceCallPinReject(
    parentWf: string,
    def: WorkflowDef,
    callsStem: string,
    gateStems: string[],
    err: InterfaceCallPinError,
    now?: number,
  ): void {
    const text = `interface call '${err.interface.name}@${err.interface.version}' bound to '${err.target}' `
      + `failed its immutable start-time pin check: ${err.detail}; this provision was refused without creating or replacing a child row — `
      + `restore the pinned bundle or start a new parent with a valid binding`;
    let recorded = false;
    this.store.tx(() => {
      const art = this.store.getArtifact(parentWf, callsStem);
      if (!art) return;
      const gateArts = this.artMap(parentWf);
      const fp = computeFingerprint(gateArts, gateStems);
      const alreadyRecorded = art.acceptance === 'rejected'
        && deepEqual(fp, art.fingerprint ?? {})
        && art.reasons.some((entry) => entry.action === 'reject'
          && entry.kind === 'structural'
          && entry.by === 'engine'
          && entry.text === text);
      if (alreadyRecorded) return;
      this.store.putArtifact({
        ...art,
        acceptance: 'rejected',
        fingerprint: fp,
        reasons: [...art.reasons, reason('reject', 'structural', 'engine', text, art.version)],
      });
      this.settle(parentWf, def, now);
      recorded = true;
    });
    if (!recorded) return;
    this.fire({ type: 'commit', workflow: parentWf, path: callsStem, action: 'reject' });
    this.fireSettled(parentWf);
  }

  /**
   * M2B: Maintain all `calls:` steps for a parent workflow.
   * Called at the top of tick (outside any tx) and as cascade-up prompt.
   * For each calls: step: spawn the child if gate is ready and no child exists;
   * re-attach if it exists; re-provide if parent inputs moved; machine-green
   * the parent artifact when the child's declared output is green and the
   * whole child workflow is done.
   */
  private maintainCalls(parentWf: string, def: WorkflowDef, now?: number): void {
    if (this._inMaintainCalls.has(parentWf) || !this.invocationCurrent(parentWf)) return;
    this._inMaintainCalls.add(parentWf);
    try {
      for (const step of def.steps) {
        if (!isCallStep(step)) continue;

        // STEP 1 — Gather gate stems and check gate readiness.
        const callsStem = step.produces[0]!.stem; // single produced artifact name
        const callsPath = callsStem;
        const gateStems = callsGateStems(step.callsInputs);
        const parentArts = this.artMap(parentWf);
        if (!this.callsGateReady(parentArts, step)) continue;

        // STEP 2 — Look up any existing child via reverse index.
        let existingChild = this.currentCallsChild(parentWf, callsPath);

        // F2: if the parent calls artifact is already `rejected` on a schema
        // refusal (see STEP 3/5 below) and the gate stems haven't moved since
        // that refusal was recorded, don't re-attempt — the same value would
        // just refuse again. The gate fingerprint on the rejected artifact is
        // the guard; a moved gate (fingerprint mismatch) means the parent
        // value may have been fixed, so fall through and retry.
        const parentCallsArtPre = this.store.getArtifact(parentWf, callsStem);
        if (!existingChild && parentCallsArtPre?.acceptance === 'rejected') {
          const gateArtsPre = this.artMap(parentWf);
          const currentGateFp = computeFingerprint(gateArtsPre, gateStems);
          if (deepEqual(currentGateFp, parentCallsArtPre.fingerprint ?? {})) continue;
        }

        // STEP 3 — SPAWN or RE-PROVISION, atomically against a FRESH snapshot.
        //
        // REL-4 spawn-time depth bound (the guard that prevents row bloat). Only an
        // OPTIMISTIC pre-check, and only when no child exists yet: a self- or
        // cross-calling def whose cycle slipped past load-time validation would
        // otherwise mint a fresh child instance (a new DB row) at every recursion
        // level until the process stack overflows. `callsAncestryDepth` walks the
        // `producedBy` chain, which is immutable after insert, so it cannot race and
        // needs no in-tx recheck. Record a rejection on the parent calls artifact
        // (clean stop; the STEP-2 F2 fingerprint guard then skips re-attempts).
        if (!existingChild && this.callsAncestryDepth(parentWf) >= this.maxCallDepth) {
          this.recordCallsDepthReject(parentWf, def, callsStem, gateStems, callTargetLabel(step), now);
          continue;
        }

        // The find-or-create AND every mapped input sync happen in ONE
        // BEGIN IMMEDIATE inside the helper, from a parent snapshot RE-READ in that
        // tx — so a child is never CREATED or WRITTEN from a snapshot older than its
        // committing transaction (closes the SPAWN and RE-PROVISION races). The
        // pre-reads above (gate readiness, findChildByParent, F2 fingerprint, depth)
        // are optimistic — they decide only whether to attempt; the helper
        // re-verifies in-tx and aborts (returns null) if the gate re-armed or an F2
        // debt landed since. F2: a child input-schema refusal (seed or re-provide)
        // is not a bug — a parent value legal per the parent's own schema can be
        // illegal per the child's — so it rolls the whole provision tx back and
        // becomes a debt on the PARENT calls artifact (mirroring green()'s
        // schema-reject branch) instead of crash-looping every subsequent tick.
        let provision: { childId: string; created: boolean; provided: string[]; clearedRejection?: boolean } | null;
        try {
          provision = this.provisionCallsChild(parentWf, def, step, callsStem, gateStems, now);
        } catch (err) {
          if (err instanceof CallsProjectionError) {
            if (this.recordCallsProjectionReject(parentWf, def, callsStem, gateStems, err, err.gateFingerprint, now)) {
              this.fire({ type: 'commit', workflow: parentWf, path: callsStem, action: 'reject' });
              this.fireSettled(parentWf);
            }
            continue;
          }
          if (err instanceof SchemaRefusalError) {
            // B2: pass the fingerprint the failed validation saw. If the gate has
            // since moved (a concurrent valid update), the recorder discards the
            // refusal and returns false — fire no schema-rejected event, and let
            // the next pass provision against the now-valid gate.
            if (this.recordCallsSchemaReject(parentWf, def, callsStem, gateStems, err, err.gateFingerprint, now)) {
              this.fire({ type: 'commit', workflow: parentWf, path: callsStem, action: 'reject', outcome: 'schema-rejected' });
              this.fireSettled(parentWf);
            }
            continue;
          }
          // WS-6: a pin violation is not a bug either — it means the installed
          // store no longer holds the bundle this parent was pinned against. It
          // becomes a visible debt on the PARENT calls artifact (never a silent
          // divergent run, and never an uncaught throw that would take the whole
          // tick down), and the STEP-2 F2 guard then stops the re-attempt loop.
          if (err instanceof CallsPinError) {
            this.recordCallsDigestReject(parentWf, def, callsStem, gateStems, err, now);
            continue;
          }
          if (err instanceof InterfaceCallPinError) {
            this.recordInterfaceCallPinReject(parentWf, def, callsStem, gateStems, err, now);
            continue;
          }
          throw err;
        }
        if (!provision) continue; // silent abort (gate re-armed / F2 debt landed) — next tick retries.

        // Post-commit events, matching the pre-C2 per-action semantics exactly:
        // only the creating connection fires `instance`; each re-provided input
        // fires a commit/provide as provideInput did; a settled + one cascade run
        // (idempotent maintenance — once per provision, not once per input) so a
        // grandchild gets re-provided in the same pass.
        if (provision.clearedRejection) {
          this.fire({ type: 'commit', workflow: parentWf, path: callsStem, action: 'retry' });
          this.fireSettled(parentWf);
        }
        if (provision.created) {
          const createdChild = this.store.getWorkflow(provision.childId);
          this.fire({
            type: 'instance',
            workflow: provision.childId,
            def: createdChild?.def ?? callTargetLabel(step),
          });
          this.fireSettled(provision.childId);
        }
        for (const name of provision.provided) {
          this.fire({ type: 'commit', workflow: provision.childId, path: name, action: 'provide' });
        }
        if (provision.provided.length > 0) {
          this.fireSettled(provision.childId);
          // provideInput's cascade-up, outside the tx (store.tx forbids re-entrancy);
          // the _inMaintainCalls guard keys on parentWf, so this nested call is safe.
          this.maintainCalls(provision.childId, this.defFor(provision.childId), now);
        }

        existingChild = this.store.getWorkflow(provision.childId);
        if (!existingChild) continue; // defensive: createInstance returned but getWorkflow failed

        // STEP 4 — Read child's declared outcome artifact.
        // §28: go through defFor so a pinned child instance is read per its own
        // pinned snapshot, not whatever def currently loads under its name.
        const childDef = this.defFor(existingChild.id);
        const childOutcomeStem = childDef.outputs![0]!; // validated by Phase-2 check
        let childArts = this.artMap(existingChild.id);
        let childOutcomeArt = childArts.get(childOutcomeStem);

        // STEP 6 — MACHINE-GREEN or STAY OWED (M2B-CASCADEUP).
        //
        // The reads below are an OPTIMISTIC gate ONLY: they decide whether to
        // *attempt* a publish or a re-arm — never what to publish. The write,
        // and a re-read+re-verify of every input it depends on, happen together
        // inside one BEGIN IMMEDIATE in the helper (publishCallsGreen /
        // rearmCallsGreen). Under WAL + BEGIN IMMEDIATE no other connection can
        // commit between that in-tx re-read and the write, so a cross-connection
        // interleave — the parent gate advanced to a newer version, or the child
        // outcome re-armed, or the child's completion state changed, between
        // this stale pre-read and the write — is caught in-tx and the pass aborts
        // (helper returns false, nothing written), deferring to the next tick.
        // The published value, whole-child done result, gate fingerprint, and
        // child-outcome pin therefore always come from ONE atomic snapshot.
        // commit/settled events fire only when the helper wrote, so an aborted
        // pass is silent to listeners.
        //
        // Re-read after potential re-provide.
        childArts = this.artMap(existingChild.id);
        childOutcomeArt = childArts.get(childOutcomeStem);
        const childIsDone = workflowDone(childDef, childArts);
        const parentCallsArt = this.store.getArtifact(parentWf, callsStem);

        // F2: don't machine-green over a schema-rejected debt — it needs a
        // human `retry` (or a moved gate, handled by the guard above) before
        // this step revisits it.
        if (parentCallsArt?.acceptance === 'rejected') continue;

        if (isGreen(childOutcomeArt) && childOutcomeArt?.value !== undefined && childIsDone) {
          const alreadyGreen = isGreen(parentCallsArt);
          const sameValue = alreadyGreen && deepEqual(childOutcomeArt.value, parentCallsArt?.value);
          // F4: version-pinning. Only machine-green when the child outcome's
          // version has moved past whatever version is currently pinned on
          // the parent artifact — this is what lets a consumer's reject
          // (propagated down, parent reopened to owed pinned to the rejected
          // child version) or a human skip (pinned at skip time) stand until
          // the child actually rebuilds past that pin, instead of being
          // silently overridden on the very next tick. (Re-checked in-tx by
          // the helper against the snapshot it commits under.)
          const pinnedVersion = existingChild.producedByInvocation && !parentCallsArt?.fingerprint?.[`__invocation_${existingChild.producedByInvocation}__`]
            ? undefined : parentCallsArt?.fingerprint?.[Engine.CHILD_OUTCOME_PIN_KEY];
          const pastPin = pinnedVersion === undefined || childOutcomeArt.version > pinnedVersion;
          if ((!alreadyGreen || !sameValue) && pastPin && parentCallsArt) {
            // parentCallsArt truthy: not-yet-materialized (pendingOwed) → skip.
            if (this.publishCallsGreen(
              parentWf, def, step, callsStem, gateStems, existingChild.id, childOutcomeStem, now,
            )) {
              this.fire({ type: 'commit', workflow: parentWf, path: callsStem, action: 'provide' });
              this.fireSettled(parentWf);
            }
          }
        } else if ((!isGreen(childOutcomeArt) || !childIsDone) && isGreen(parentCallsArt) && parentCallsArt) {
          // M2B-REARM: the child outcome is no longer green (e.g. re-provide
          // re-armed it), OR the outcome is green while the child still has
          // outstanding work. Re-arm the parent mirror to owed so deep descent
          // can keep driving the child and downstream re-runs only after the
          // whole child completes. The cascade cannot detect either condition
          // because a calls: step declares consumes: [].
          if (this.rearmCallsGreen(parentWf, def, callsStem, existingChild.id, childOutcomeStem, now)) {
            this.fire({ type: 'commit', workflow: parentWf, path: callsStem, action: 'retry' });
            this.fireSettled(parentWf);
          }
        }
      }
    } finally {
      this._inMaintainCalls.delete(parentWf);
    }
  }

  /**
   * Resolve every mapped child input from `parentArts` via `resolveCallsInputValue`.
   * Skips bindings whose parent artifact has `value === undefined` (nothing to provide).
   * Shared by `provisionCallsChild` (seed and re-provide) and `childConsistentWithGate`.
   */
  private resolveMappedChildInputs(
    parentArts: ArtifactMap,
    step: StepDef,
  ): Array<{ childInputName: string; value: Record<string, unknown> }> {
    const resolved: Array<{ childInputName: string; value: Record<string, unknown> }> = [];
    for (const [childInputName, binding] of Object.entries(step.callsInputs ?? {})) {
      const stem = callsInputStem(binding);
      const parentArt = parentArts.get(stem);
      if (parentArt?.value === undefined) continue;
      const res = resolveCallsInputValue(binding, parentArt.value);
      if (!res.ok) {
        throw new CallsProjectionError(
          childInputName,
          stem,
          isCallsInputProjection(binding) ? binding.path : '',
          res.detail,
        );
      }
      resolved.push({ childInputName, value: res.value });
    }
    return resolved;
  }

  /**
   * Consistency invariant for a `calls:` step: every child input wired from a
   * parent gate artifact whose value is defined must resolve cleanly and
   * deepEqual the child's current input value. Uses `resolveMappedChildInputs`,
   * matching `provisionCallsChild` directly.
   */
  private childConsistentWithGate(parentArts: ArtifactMap, childArts: ArtifactMap, step: StepDef): boolean {
    let mappedInputs: Array<{ childInputName: string; value: Record<string, unknown> }>;
    try {
      mappedInputs = this.resolveMappedChildInputs(parentArts, step);
    } catch (err) {
      if (err instanceof CallsProjectionError) return false;
      throw err;
    }
    for (const { childInputName, value } of mappedInputs) {
      const childInputArt = childArts.get(childInputName);
      if (!deepEqual(value, childInputArt?.value)) return false;
    }
    return true;
  }

  /**
   * STEP 6 machine-green as an atomic snapshot-and-commit. maintainCalls'
   * optimistic pre-reads decide only WHETHER to call this; the decision inputs
   * are all re-read and re-verified here INSIDE the same BEGIN IMMEDIATE that
   * performs the write, so the published value, the gate fingerprint it claims,
   * and the child-outcome pin come from ONE snapshot. Any verify failing aborts
   * the publish (returns false; the commit is a no-op — do NOT throw, there is
   * nothing to roll back, and an abort must not record debt/reasons/fingerprint:
   * the state is simply "not yet" and the next tick redoes the pass against
   * fresh state). Returns true only when it actually wrote, so the caller fires
   * commit/settled events only on a real publish.
   */
  private publishCallsGreen(
    parentWf: string,
    def: WorkflowDef,
    step: StepDef,
    callsStem: string,
    gateStems: string[],
    expectedChildId: string,
    childOutcomeStem: string,
    now?: number,
  ): boolean {
    return this.store.tx(() => {
      const parentArts = this.artMap(parentWf);
      const parentCallsArt = this.store.getArtifact(parentWf, callsStem);
      // Vanished, or an F2 schema-reject debt landed since the pre-read → abort.
      if (!parentCallsArt || parentCallsArt.acceptance === 'rejected') return false;

      // Same child the optimistic read saw; a different id means the tree moved.
      const child = this.currentCallsChild(parentWf, callsStem);
      if (!child || child.id !== expectedChildId) return false;

      const childDef = this.defFor(child.id);
      const currentChildOutcomeStem = childDef.outputs?.[0];
      if (currentChildOutcomeStem !== childOutcomeStem) return false;
      const childArts = this.artMap(child.id);
      const childOutcomeArt = childArts.get(currentChildOutcomeStem);
      // Child re-armed, or still has outstanding work, between the pre-read and
      // here → defer. Only this in-tx snapshot authorizes publication.
      if (!childOutcomeArt || !isGreen(childOutcomeArt) || childOutcomeArt.value === undefined) return false;
      if (!workflowDone(childDef, childArts)) return false;

      // Gate still ready, and the child still consistent with the gate values
      // the fingerprint is about to claim (the heart of the fix).
      if (!this.callsGateReady(parentArts, step)) return false;
      if (!this.childConsistentWithGate(parentArts, childArts, step)) return false;

      // Idempotent no-op: another connection already published this exact value.
      const alreadyGreen = isGreen(parentCallsArt);
      if (alreadyGreen && deepEqual(childOutcomeArt.value, parentCallsArt.value)) return false;

      // F4 version pin, recomputed from the in-tx child outcome version.
      const pinnedVersion = child.producedByInvocation && !parentCallsArt.fingerprint?.[`__invocation_${child.producedByInvocation}__`]
        ? undefined : parentCallsArt.fingerprint?.[Engine.CHILD_OUTCOME_PIN_KEY];
      if (pinnedVersion !== undefined && childOutcomeArt.version <= pinnedVersion) return false;

      const fp = computeFingerprint(parentArts, gateStems);
      if (child.producedByInvocation) fp[`__invocation_${child.producedByInvocation}__`] = 1;
      fp[Engine.CHILD_OUTCOME_PIN_KEY] = childOutcomeArt.version;
      // Do NOT set terminal: calls: artifact must be re-armable if gate inputs move.
      this.store.putArtifact({
        ...parentCallsArt,
        acceptance: 'green',
        version: parentCallsArt.version + 1,
        value: childOutcomeArt.value,
        fingerprint: fp,
      }, { action: 'provided', actor: 'engine', reason: 'child outcome provided' });
      this.settle(parentWf, def, now);
      return true;
    });
  }

  /**
   * STEP 6 re-arm as the mirror-image atomic guard. maintainCalls' optimistic
   * pre-read decides only WHETHER to call this; the parent artifact AND the
   * child definition/artifacts are re-read inside the write lock, and the
   * re-arm happens only if the parent is still green AND either the child
   * outcome is non-green or the whole child is unfinished in-tx. If the outcome
   * is green and the child is done by then, this does nothing (returns false)
   * and the next maintainCalls pass publishes normally. Returns true only when
   * it wrote.
   */
  private rearmCallsGreen(
    parentWf: string,
    def: WorkflowDef,
    callsStem: string,
    expectedChildId: string,
    childOutcomeStem: string,
    now?: number,
  ): boolean {
    return this.store.tx(() => {
      const artNow = this.store.getArtifact(parentWf, callsStem);
      if (!artNow || !isGreen(artNow)) return false; // already re-armed or gone
      const child = this.currentCallsChild(parentWf, callsStem);
      if (!child || child.id !== expectedChildId) return false;
      const childDef = this.defFor(child.id);
      const currentChildOutcomeStem = childDef.outputs?.[0];
      if (currentChildOutcomeStem !== childOutcomeStem) return false;
      const childArts = this.artMap(child.id);
      const childOutcomeArt = childArts.get(currentChildOutcomeStem);
      const childIsDone = workflowDone(childDef, childArts);
      // Green outcome plus whole-child completion means the mirror is valid.
      if (isGreen(childOutcomeArt) && childIsDone) return false;

      const childOutcomeGreenButUnfinished = isGreen(childOutcomeArt) && !childIsDone;
      let fingerprint = artNow.fingerprint;
      let reasonText = 'gate input moved: child re-running';
      if (childOutcomeGreenButUnfinished) {
        fingerprint = { ...(artNow.fingerprint ?? {}) };
        delete fingerprint[Engine.CHILD_OUTCOME_PIN_KEY];
        reasonText = 'called workflow is not done';
      }
      this.store.putArtifact({
        ...artNow,
        acceptance: 'owed',
        fingerprint,
        reasons: [...artNow.reasons, {
          at: nowMs(),
          action: 'reopen' as const,
          kind: 'structural' as const,
          by: 'engine' as const,
          text: reasonText,
          fromVersion: artNow.version,
        }],
      });
      this.settle(parentWf, def, now);
      return true;
    });
  }

  /**
   * M2B cascade-up prompt: if `workflow` has a producedBy link, trigger
   * maintainCalls on its parent so the parent reflects the child's progress promptly.
   * Called after child commits (green, close) — outside any open tx.
   */
  private triggerParentIfChild(workflow: string): void {
    const wfRow = this.store.getWorkflow(workflow);
    if (!wfRow?.producedBy) return;
    const { parentWf } = wfRow.producedBy;
    if (this._inMaintainCalls.has(parentWf) || !this.invocationCurrent(parentWf)) return;
    const parentWfRow = this.store.getWorkflow(parentWf);
    if (!parentWfRow) return;
    // §28: go through defFor so a pinned parent instance is maintained per its
    // own pinned snapshot, not whatever def currently loads under its name.
    const parentDef = this.defFor(parentWf);
    this.maintainCalls(parentWf, parentDef);
    this.fireSettled(parentWf);
  }

  private resolveFiring(workflow: string, def: WorkflowDef, f: Firing, arts: ArtifactMap,
    modifier: string | undefined, opts: ReadyOptions): ResolvedStepContext {
    return resolveStepCapabilities({ ...opts,
      DefRef: { bundleDigest: def.bundleDigest ?? '', workflowName: def.name }, step: f.step,
      authored: this.step(def, f.step).capabilities,
      meaningDigest: valueDigestHex(this.step(def, f.step)),
      evidenceGeneration: valueDigestHex(computeFingerprint(arts, f.inputs)),
      modifier: this.routingFor(this.step(def, f.step), f, arts, modifier).modifier,
    });
  }

  private taskFresh(workflow: string, step: string, key: string, now: number, def: WorkflowDef): boolean {
    const task = this.store.getTask(workflow, step, key);
    if (task?.status !== 'claimed' || !task.run) return false;
    const run = this.store.getRun(task.run);
    const sd = this.step(def, step);
    return !!run && run.outcome === undefined && (task.claimedAt === undefined
      || this.isClaimFresh(task, now, this.effectiveTtl(sd), this.effectiveMaxLease(sd)));
  }

  /** Verify every ancestor edge, also for callers scanning a child directly. */
  private readyAncestry(workflow: string): WorkflowRow[] | null {
    const rows: WorkflowRow[] = [];
    let row = this.store.getWorkflow(workflow);
    while (row) {
      if (rows.some(r => r.id === row!.id) || rows.length > this.maxCallDepth) return null;
      rows.push(row);
      if (!this.invocationCurrent(row.id)) return null;
      if (!row.producedBy) return rows;
      const parent = this.store.getWorkflow(row.producedBy.parentWf);
      const step = parent?.defSnapshot?.steps.find(s => isCallStep(s) && s.produces[0]?.stem === row!.producedBy!.parentPath);
      if (!parent || !step || this.currentCallsChild(parent.id, row.producedBy.parentPath)?.id !== row.id) return null;
      const arts = this.artMap(parent.id);
      if (arts.get(row.producedBy.parentPath)?.acceptance !== 'owed' || !this.callsGateReady(arts, step)
	|| !this.childConsistentWithGate(arts, this.artMap(row.id), step)) return null;
      row = parent;
    }
    return null;
  }

  private readyFrames(workflow: string, deep: boolean): WorkflowRow[] {
    const frames: WorkflowRow[] = [];
    const visit = (id: string, depth: number): void => {
      if (depth > this.maxCallDepth) throw new Error('calls depth limit exceeded during ready scan');
      if (frames.some(f => f.id === id) || !this.readyAncestry(id)) return;
      const row = this.store.getWorkflow(id)!;
      frames.push(row);
      if (deep) for (const { child } of this.callsDescendTargets(id, this.instanceFor(id).def)) visit(child.id, depth + 1);
    };
    visit(workflow, 0);
    return frames;
  }

  /** CAS I/O completes before SQLite evaluation. Keep the same store guard
   * through the final read/claim so definition removal cannot race the write. */
  private verifiedReadyDefinitions(workflow: string, deep: boolean): Map<string, WorkflowDef> | { frameId: string } {
    const verified = new Map<string, WorkflowDef>();
    for (const frame of this.readyFrames(workflow, deep)) {
      for (const row of this.readyAncestry(frame.id) ?? []) {
	if (verified.has(row.id)) continue;
	try {
	  const ref = this.pinnedRef(row.id);
	  if (!ref || !row.defSnapshot) return { frameId: row.id };
	  const def = this.resolveDef(row.def, row.defSnapshot, ref.bundleDigest);
	  if (!this.verifyInvocationDefinition(def) || valueDigestHex(def) !== valueDigestHex(row.defSnapshot)) return { frameId: row.id };
	  verified.set(row.id, def);
	} catch { return { frameId: row.id }; }
      }
    }
    return verified;
  }

  private collectReady(workflow: string, opts: ReadyOptions, verified: Map<string, WorkflowDef>):
    | { kind: 'ready'; entries: Array<{ ready: ReadyFiring; firing: Firing; def: WorkflowDef; arts: ArtifactMap; modifier?: string }> }
    | { kind: 'unverified'; frameId: string } | { kind: 'inactive' } {
    if (!this.readyAncestry(workflow)) return { kind: 'inactive' };
    const entries: Array<{ ready: ReadyFiring; firing: Firing; def: WorkflowDef; arts: ArtifactMap; modifier?: string }> = [];
    const now = opts.now!;
    for (const row of this.readyFrames(workflow, opts.deep ?? true)) {
      const ancestry = this.readyAncestry(row.id)!;
      for (const ancestor of ancestry) {
	if (!verified.has(ancestor.id) || valueDigestHex(ancestor.defSnapshot) !== valueDigestHex(verified.get(ancestor.id))) {
	  return { kind: 'unverified', frameId: ancestor.id };
	}
      }
      const def = verified.get(row.id)!;
      const arts = this.artMap(row.id);
      const contexts = new Map<Firing, ResolvedStepContext>();
      const firings = eligibleFirings(def, arts, this.computeTimeFacts(def, row.id, arts, now), { modifier: row.modifier });
      const { selected } = this.applySchedule(row.id, def, firings, now, arts, opts.capabilities ? [...opts.capabilities] : undefined,
	row.modifier, {}, {}, {}, contexts, {}, opts);
      const stateDigest = valueDigestHex(ancestry.map(a => ({ row: a, artifacts: this.store.listArtifacts(a.id),
	tasks: this.store.listTasks(a.id), runs: this.store.listRuns(a.id).map(r => ({ id: r.id, outcome: r.outcome ?? null,
	  createdAt: r.createdAt, updatedAt: r.updatedAt })),
	admission: this.store.getAdmission(this.store.rootWorkflow(a.id)) ?? null,
	alarms: a.defSnapshot!.steps.map(s => [s.name, this.store.getAlarm(a.id, s.name) ?? null]),
      })));
      for (const f of selected) {
	const resolved = contexts.get(f)!;
	const routing = this.routingFor(this.step(def, f.step), f, arts, row.modifier);
	// buildOrder is read-only. A workdir refusal is not an eligible choice.
	const preview = this.buildOrder(def, row.id, 'ready-preview', f, arts, computeFingerprint(arts, f.inputs), routing, resolved);
	if ('deferred' in preview) continue;
	const ready: ReadyFiring = immutable({ workflow, frameId: row.id,
	  DefRef: { bundleDigest: def.bundleDigest!, workflowName: def.name }, step: f.step, key: f.key,
	  inputFingerprint: computeFingerprint(arts, f.inputs),
	  admissionEpoch: this.store.getAdmission(this.store.rootWorkflow(row.id))?.epoch ?? null,
	  executorKind: this.step(def, f.step).executor ?? 'agent',
	  meaningDigest: valueDigestHex(this.step(def, f.step)),
	  evidenceGeneration: valueDigestHex(computeFingerprint(arts, f.inputs)), stateDigest, resolved,
	});
	entries.push({ ready, firing: f, def, arts, modifier: row.modifier });
      }
    }
    return { kind: 'ready', entries };
  }

  /** Maintain the tree, then read actual eligible choices without leases or
   * attempts. Evaluate preference/inference after this method returns. */
  snapshotReady(workflow: string, options: ReadyOptions): SnapshotReadyResult {
    const opts = immutable(structuredClone({ ...options, now: options.now ?? nowMs() }));
    if (!this.store.getWorkflow(workflow) || !this.invocationCurrent(workflow)) return { kind: 'inactive' };
    this.tickInternal(workflow, opts.now, opts.deep ?? true, undefined, new Set(), 0, undefined, {}, {}, {}, {}, true);
    const verified = this.verifiedReadyDefinitions(workflow, opts.deep ?? true);
    if (!(verified instanceof Map)) return { kind: 'unverified', ...verified };
    return this.withInvocationDefinitions([...verified.values()], () => this.store.readTx(() => {
      const result = this.collectReady(workflow, opts, verified);
      return result.kind === 'ready' ? immutable({ kind: 'ready' as const, firings: result.entries.map(e => e.ready) }) : result;
    }));
  }

  /** One exact conditional write; there is deliberately no implicit fallback.
   * On stale advice call snapshotReady again and submit a fresh plan. External
   * authority revisions are trusted projections, revalidated by the service. */
  claimReady(plan: ReadyClaimPlan, options: ReadyOptions): ClaimReadyResult {
    if (!jsonOnly(plan) || !record(plan) || !record(plan.firing) || !record(plan.lane)
      || ![plan.candidateDigest, plan.evidenceDigest, plan.policyDigest].every(v => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v))
      || typeof plan.authorityRevision !== 'string' || !plan.authorityRevision
      || typeof plan.firing.workflow !== 'string' || typeof plan.firing.frameId !== 'string'
      || typeof plan.lane.id !== 'string' || !plan.lane.id || typeof plan.lane.slot !== 'string' || !plan.lane.slot
      || typeof plan.lane.executorKind !== 'string' || !plan.lane.executorKind
      || !Number.isSafeInteger(plan.lane.capacity) || plan.lane.capacity < 1 || !Number.isFinite(plan.lane.expiresAt)
      || plan.lane.revision !== plan.authorityRevision) return { kind: 'invalid-plan' };
    const chosen = immutable(structuredClone(plan));
    const opts = immutable(structuredClone({ ...options, now: options.now ?? nowMs() }));
    const verified = this.verifiedReadyDefinitions(chosen.firing.workflow, opts.deep ?? true);
    if (!(verified instanceof Map)) return { kind: 'unverified', ...verified };
    return this.withInvocationDefinitions([...verified.values()], () => this.store.tx(() => {
      const result = this.collectReady(chosen.firing.workflow, opts, verified);
      if (result.kind === 'unverified') return result;
      if (result.kind !== 'ready') return { kind: 'stale' };
      const entry = result.entries.find(e => valueDigestHex(e.ready) === valueDigestHex(chosen.firing));
      if (!entry) return { kind: 'stale' };
      const lane = chosen.lane;
      if (lane.expiresAt <= opts.now || lane.executorKind !== entry.ready.executorKind) return { kind: 'lane-unavailable' };
      // No lane/slot field is written to the signed Order. Store admission,
      // the real claim, and single-use consumption share this write lock.
      const order = this.store.withDispatchSlot(lane, valueDigestHex(chosen), opts.now, () => {
	const claimed = this.claim(entry.ready.frameId, entry.def, entry.firing, entry.arts, opts.now,
	  entry.modifier, entry.ready.resolved);
	if (!claimed || claimed === 'in-flight' || 'deferred' in claimed) {
	  // Preview/currentness already checked this exact firing. Fail closed
	  // and roll back if a future writer makes the claim disagree.
	  throw new Error('ready firing changed during atomic claim');
	}
	return claimed;
      });
      if (!order) return { kind: 'lane-unavailable' };
      if (entry.firing.cause === 'idle') this.store.clearAlarm(entry.ready.frameId, entry.firing.step);
      return { kind: 'claimed', order };
    }));
  }

  // ---- the tick (maintain → reap → eligible → cadence/budget → claim) --------

  /**
   * Pull eligible orders for `workflow`. §23.6.8: **deep by default** — after
   * maintaining and ticking this instance, descend into every live `calls:`
   * child (recursively, grandchildren too) and fold their orders / reaps /
   * deferrals / `dueAt` into the returned result so a driver that ticks only
   * the root drives the whole composed tree (a shallow tick would deadlock a
   * `calls:` workflow — the child's eligible steps would never be claimed).
   * Pass `{ deep: false }` (CLI `--shallow`) to restore the pre-deep behavior:
   * only this instance's own orders. See `TickResult` for the fold semantics.
   */
  tick(
    workflow: string,
    opts: {
      now?: number;
      deep?: boolean;
      /**
       * The claiming crew's capabilities. OMITTING this is not the same as
       * passing `[]`: omitted means "no filter presented" (a local operator or
       * test driver — everything matches, as before capabilities existed),
       * while `[]` means a crew that serves nothing and therefore matches only
       * capability-silent steps. See `claimMatches`.
       */
      capabilities?: string[];
      /**
       * Per-offered-capability claim mode, keyed by the COMPOSED capability
       * (`wise:deep`), supplied by the caller that can see crew bindings — the
       * hub. Any capability absent from the map is matched by name part
       * (`DEFAULT_MATCH_MODE`), which is what a caller with no binding
       * knowledge should get: the permissive tier. The pure engine never
       * decides a mode, it only enforces the one it is handed.
       */
      matchModes?: Record<string, MatchMode>;
      /**
       * Per-AUTHORED-capability substitution, applied BEFORE the offer composes
       * with the modifier, so one entry covers every grade a step can be
       * offered at. Supplied by the same caller that supplies `matchModes` and
       * for the same reason — deciding what an authored name means in this org
       * requires reading an install-scoped table the pure engine cannot see.
       * Substitution is a single hop and the value is never validated; the
       * caller resolves any chain first. See `applyCapabilityMappings`.
       *
       * Absent or empty is exact identity: the offer is composed from the
       * authored list itself, byte for byte, as before this input existed.
       *
       * Distinct from `capabilityRewrites` below, which is keyed by the
       * COMPOSED string and applied AFTER composition. Both may apply in one
       * tick, in that order.
       */
      capabilityMappings?: CapabilityMappings;
      /**
       * Per-offered-capability reroute, keyed by the COMPOSED capability the
       * offer would otherwise carry. Supplied by the same caller that supplies
       * `matchModes` and for the same reason — choosing a reroute target means
       * reading crew bindings, which the pure engine cannot see. Substitution
       * is a single hop; the caller resolves any chain before calling. See
       * `applyCapabilityRewrites`.
       *
       * A rewrite changes what the offer IS, not what the run asked for: the
       * instance's stored modifier is never touched, so re-reading the run
       * record still shows the grade of service that was requested.
       */
      capabilityRewrites?: CapabilityRewrites;
      /**
       * Per-offered-capability crews matched by the caller that owns routing
       * bindings. The pure engine cannot compute this; it stamps the supplied
       * match result onto the order that is actually served.
       */
      crewStamps?: CrewStamps;
      /** Explicit trusted-host command lane. Only command steps consult this
       * synchronous predicate; agent capability/modifier matching is unchanged.
       * The host owns principal grants and opt-in. This is never caller-supplied
       * executable code on the Hub wire. Omission retains the class-crew route. */
      commandClaims?: (workflow: string, step: string) => boolean;
    } = {},
  ): TickResult {
    // `capabilities` is passed through AS GIVEN — an omitted filter (undefined)
    // and an empty list are different claims. See `claimMatches`.
    return this.tickInternal(
      workflow,
      opts.now ?? nowMs(),
      opts.deep ?? true,
      opts.capabilities,
      new Set(),
      0,
      undefined,
      opts.matchModes ?? {},
      opts.capabilityMappings ?? {},
      opts.capabilityRewrites ?? {},
      opts.crewStamps ?? {},
      false,
      opts.commandClaims,
    );
  }

  /**
   * The recursive tick worker. Runs this instance's own maintain → reap →
   * eligible → claim cycle (its body is byte-for-byte the pre-deep `tick`,
   * kept inside its own `store.tx`), then — when `deep` — descends into each
   * live `calls:` child by calling itself again. The descent MUST run OUTSIDE
   * this frame's `store.tx`: `store.tx` forbids re-entrancy, and every child
   * frame opens its own tx (via its own `maintainCalls` + tick body), so a
   * child is driven by a full nested `tickInternal`, never a child tx opened
   * inside the parent's.
   *
   * REL-4: `visited` (a set of workflow INSTANCE ids) is NOT a sufficient guard
   * against a `calls:` cycle. Each descent level's `maintainCalls` SPAWNS a
   * brand-new child instance, so a self-calling def produces a fresh id at every
   * level — `visited` never trips, and recursion would run unbounded (one DB row
   * per level) until the stack overflows. The real guard is the `maxCallDepth`
   * bound: `maintainCalls` refuses to spawn past it (so a newly-created tree can
   * never get here too deep), and the `depth` check below is the belt-and-braces
   * backstop for a PRE-EXISTING deep tree (e.g. a DB written by an older build
   * before the spawn bound existed) — it throws rather than overflow the stack.
   * `visited` still earns its keep as a re-entrancy guard for a genuinely
   * re-encountered instance within one tick.
   *
   * B1 (in-tx descent claim guard): a deep parent descends into a child by
   * calling this again with `parentEdge` — the calls: edge the child hangs
   * from. Inside the child frame's OWN claim tx, before any child order is
   * issued, we re-verify that the parent gate and the child's synchronized
   * inputs are still mutually consistent with the CURRENTLY-committed parent
   * state (the same predicate `publishCallsGreen` uses on the publish side).
   * `provisionCallsChild` commits child input v1; another connection can advance
   * the parent to v2 before this non-transactional descent claims — without the
   * guard the child claims work against the stale v1. On mismatch the frame
   * issues nothing and its subtree is not descended; the next parent tick
   * re-synchronizes via `maintainCalls`. Absent `parentEdge` = the root frame,
   * unguarded (nothing above it to be inconsistent with). Each frame checks only
   * its IMMEDIATE parent edge; a grandchild gets its own edge from the child
   * frame's descent loop, so every issued order in the tree is guarded by the
   * edge it hangs from. The guard is silent (no debt/reasons/events), mirroring
   * the abort discipline of `publishCallsGreen`/`provisionCallsChild`.
   */
  private tickInternal(
    workflow: string,
    now: number,
    deep: boolean,
    capabilities: string[] | undefined,
    visited: Set<string>,
    depth: number,
    parentEdge?: { parentWf: string; step: StepDef; callsStem: string },
    matchModes: Record<string, MatchMode> = {},
    capabilityMappings: CapabilityMappings = {},
    capabilityRewrites: CapabilityRewrites = {},
    crewStamps: CrewStamps = {},
    maintenanceOnly = false,
    commandClaims?: (workflow: string, step: string) => boolean,
  ): TickResult {
    if (depth > this.maxCallDepth) {
      throw new Error(
        `calls depth limit exceeded (maxCallDepth=${this.maxCallDepth}) ticking '${workflow}': `
        + `a calls: composition is deeper than the bound, which usually means a calls: cycle `
        + `in the definition set; raise maxCallDepth via Engine opts only if this depth is intentional`,
      );
    }
    if (!this.invocationCurrent(workflow)) return { workflow, orders: [], reaped: 0, deferred: [] };
    if (visited.has(workflow)) return { workflow, orders: [], reaped: 0, deferred: [] };
    visited.add(workflow);
    // ONE run-record read per frame yields both the pinned def and the run's
    // routing modifier. Each frame reads its OWN instance, so a calls: child is
    // composed against the child's modifier, never the parent's.
    const { def, modifier } = this.instanceFor(workflow);
    // M2B: maintain calls: child instances before the normal tick/reap/claim cycle.
    this.maintainCalls(workflow, def, now);
    // B1: set inside the frame tx when the parent↔child consistency guard fires;
    // read after the tx to suppress this subtree's descent too.
    let staleEdge = false;
    const result = this.store.tx(() => {
      this.settle(workflow, def, now);
      const reaped = this.reap(workflow, now, def);

      const arts = this.artMap(workflow);

      // B1: in-tx descent claim guard. `arts` is THIS (child) frame's snapshot,
      // already read inside the write lock. Re-verify the immediate parent edge
      // against ONE fresh in-tx parent snapshot (`artMap`/`listArtifacts`, NOT a
      // separate `store.getArtifact` for the calls key — E2 busy_timeout GOTCHA)
      // before claiming any order. Reuses the exact descend condition (Fix B3's
      // owed-only) and `publishCallsGreen`'s gate-ready + child-consistency
      // predicates, so claim-side and publish-side never drift. On mismatch the
      // parent advanced since provision: settle/reap already ran and stay (both
      // child-local and useful), but this frame issues no firings/claims and its
      // subtree is skipped below. Next parent tick re-synchronizes.
      if (!this.invocationCurrent(workflow)) {
        staleEdge = true;
        return { workflow, orders: [], reaped, deferred: [] } as TickResult;
      }
      if (parentEdge) {
        const pArts = this.artMap(parentEdge.parentWf);
        const callsArt = pArts.get(parentEdge.callsStem);
        if (callsArt?.acceptance !== 'owed'
          || !this.callsGateReady(pArts, parentEdge.step)
          || !this.childConsistentWithGate(pArts, arts, parentEdge.step)) {
          staleEdge = true;
          const dueAt = this.computeDueAt(def, workflow, now);
          const r: TickResult = { workflow, orders: [], reaped, deferred: [] };
          if (dueAt !== null) r.dueAt = dueAt;
          return r;
        }
      }

      // Compute time facts for idle eligibility (clock-read boundary).
      const timeFacts = this.computeTimeFacts(def, workflow, arts, now);

      const firings = eligibleFirings(def, arts, timeFacts, { modifier });
      const contexts = new Map<Firing, ResolvedStepContext>();
      const { selected, deferred } = maintenanceOnly ? { selected: [], deferred: [] }
	: this.applySchedule(workflow, def, firings, now, arts, capabilities, modifier, matchModes, capabilityMappings, capabilityRewrites, contexts, crewStamps, undefined, commandClaims);

      const orders: Order[] = [];
      const allDeferred: DeferredFiring[] = [...deferred];
      for (const f of maintenanceOnly ? [] : selected) {
	const claimed = this.claim(workflow, def, f, arts, now, modifier, contexts.get(f));
        if (claimed === 'in-flight') {
          const d: DeferredFiring = { step: f.step, key: f.key, inputs: f.inputs, outputs: f.outputs, reason: 'in-flight' };
          if (f.index !== undefined) d.index = f.index;
          allDeferred.push(d);
        } else if (claimed && typeof claimed === 'object' && 'deferred' in claimed) {
          allDeferred.push(claimed.deferred);
        } else if (claimed) {
          // Consume an idle alarm only after the order and run are claimed. A
          // workdir-unresolved firing must retain its alarm so the next tick can retry.
          if (f.cause === 'idle') this.store.clearAlarm(workflow, f.step);
          orders.push(claimed);
        }
      }

      // E-DUE: compute earliest pending time-trigger for the result.
      const dueAt = this.computeDueAt(def, workflow, now);

      const r: TickResult = { workflow, orders, reaped, deferred: allDeferred };
      if (dueAt !== null) r.dueAt = dueAt;
      return r;
    });

    // §23.6.8 DESCENT — outside this frame's tx (see method doc). Drive each
    // live calls: child with its own full tickInternal and fold its result up.
    // B1: when this frame's own inputs are disputed (guard fired), skip the whole
    // subtree — do not tick grandchildren off a frame that issued nothing.
    if (deep && !staleEdge) {
      for (const { step, child } of this.callsDescendTargets(workflow, def)) {
        const cr = this.tickInternal(child.id, now, deep, capabilities, visited, depth + 1, {
          parentWf: workflow,
          step,
          callsStem: step.produces[0]!.stem,
		}, matchModes, capabilityMappings, capabilityRewrites, crewStamps, maintenanceOnly, commandClaims);
        // orders: flatten; each Order already carries its own `workflow`.
        result.orders.push(...cr.orders);
        // deferred: stamp child-originated entries with the child id, preserving
        // a grandchild's already-stamped id (absent = ticked root, see type doc).
        for (const d of cr.deferred) {
          result.deferred.push({ ...d, workflow: d.workflow ?? cr.workflow });
        }
        // reaped: sum across the tree (also reaps dead child leases that would
        // otherwise sit until someone ticked the child directly).
        result.reaped += cr.reaped;
        // dueAt: min across the tree; stays absent when neither side has one.
        if (cr.dueAt !== undefined) {
          result.dueAt = result.dueAt === undefined ? cr.dueAt : Math.min(result.dueAt, cr.dueAt);
        }
      }
    }
    return result;
  }

  /**
   * §23.6.8: is a `calls:` step's gate ready — i.e. every parent artifact wired
   * into `callsInputs` is green? Shared by `maintainCalls` STEP 1 and
   * `callsDescendTargets` so the descend condition can never drift from the
   * spawn/re-provide condition. Empty gate (`callsInputs: {}`) is always ready.
   */
  private callsGateReady(parentArts: ArtifactMap, step: StepDef): boolean {
    const gateStems = callsGateStems(step.callsInputs);
    return gateStems.length === 0 || gateStems.every((s) => isGreen(parentArts.get(s)));
  }

  /**
   * §23.6.8: the live `calls:` children a deep tick should descend into, one
   * per calls: step whose (1) gate is green, (2) child instance exists, and
   * (3) the parent calls artifact is specifically `owed`. Read AFTER
   * `maintainCalls` has run this frame, so a just-spawned child is visible and
   * a just-machine-greened debt is correctly skipped. Consequences that fall
   * out for free: gate re-armed after spawn → not ready → no descend
   * (consistent with maintainCalls bailing at STEP 1, never driving work on
   * disputed inputs); debt already paid → skip.
   *
   * B3: condition (3) descends ONLY on `owed`, never on any non-green state.
   * `owed` is the sole live producer debt: it covers the fresh spawn, the F4
   * propagated-reject reopen (parent reopened to owed pinned at the rejected
   * child version), and `rearmCallsGreen`'s reopen — all of which legitimately
   * want child work driven. `green` is paid; `rejected` (F2 schema / REL-4 depth
   * refusal) needs a human `retry` or a moved gate handled by `maintainCalls`,
   * never child work; `skipped` is a human-declared dead branch; `retracted` is
   * terminal; `submitted` is not a producer debt (a calls artifact is machine
   * -greened and should never be `submitted`) — none of these represent live
   * child work, so descending into them issued orders for dead/refused branches.
   */
  private callsDescendTargets(parentWf: string, def: WorkflowDef): Array<{ step: StepDef; child: WorkflowRow }> {
    const arts = this.artMap(parentWf);
    const out: Array<{ step: StepDef; child: WorkflowRow }> = [];
    for (const step of def.steps) {
      if (!isCallStep(step)) continue;
      const stem = step.produces[0]!.stem;
      if (!this.callsGateReady(arts, step)) continue; // 1. gate green
      const child = this.currentCallsChild(parentWf, stem);
      if (!child) continue; // 2. child exists
      if (arts.get(stem)?.acceptance !== 'owed') continue; // 3. descend only on an owed debt
      out.push({ step, child });
    }
    return out;
  }

  /**
   * Per-step cadence + daily budget + parallel cap over the eligible firings.
   *
   * A2: `capabilities` is the tick caller's claim filter, matched against the
   * step's OFFERED capabilities — the authored list mapped onto the caller's
   * own capability names, composed with the modifier this firing will actually
   * be offered under (`wise` + `deep` → `wise:deep`), then rewritten by any
   * reroute the caller decided on, which is the same list the order will carry.
   * `claimMatches` owns the rule;
   * see it for the four cases (no filter presented, capability-silent step,
   * empty caller list, both non-empty) and for what `matchModes` changes.
   * A firing this caller may not claim is deferred as `'capability-mismatch'`.
   * Filtering here (before cadence/budget) means a mismatched firing never
   * consumes the caller's slots and never perturbs cadence math.
   *
   * The filter is per FIRING, not per step, because §7 escalation is per firing:
   * on a map step one element may have escalated to `build:deep` while its
   * siblings are still offered at `build:standard`, and a crew bound to only one
   * of those must be judged against the compound its own firing carries. With no
   * escalation authored every firing of a step composes identically, so this
   * behaves exactly as a per-step filter would.
   */
  private applySchedule(
    workflow: string,
    def: WorkflowDef,
    firings: Firing[],
    now: number,
    arts: ArtifactMap,
    capabilities: string[] | undefined,
    modifier: string | undefined,
    matchModes: Record<string, MatchMode>,
    capabilityMappings: CapabilityMappings,
    capabilityRewrites: CapabilityRewrites,
    contexts: Map<Firing, ResolvedStepContext>,
    crewStamps: CrewStamps,
    readyOptions?: ReadyOptions,
    commandClaims?: (workflow: string, step: string) => boolean,
  ): { selected: Firing[]; deferred: DeferredFiring[] } {
    const midnight = localMidnightMs(now);
    const selected: Firing[] = [];
    const deferred: DeferredFiring[] = [];

    const defer = (f: Firing, reason: DeferredReason): void => {
      const d: DeferredFiring = { step: f.step, key: f.key, inputs: f.inputs, outputs: f.outputs, reason };
      if (f.index !== undefined) d.index = f.index;
      deferred.push(d);
    };

    for (const step of def.steps) {
      const all = firings.filter((f) => f.step === step.name);
      if (all.length === 0) continue;

      // A2: caller capability filter vs. this firing's COMPOSED offer. Composed
      // here, not authored, so a caller bound to `wise:deep` is judged against
      // what the order will actually carry — including a mapping onto the org's
      // own capability vocabulary, including when `deep` came from the
      // escalation rule rather than the run, and including a reroute the caller
      // decided on. The filter and `buildOrder` apply the same three functions
      // in the same order, so what is matched is always what gets stamped.
      const stepFirings: Firing[] = [];
      for (const f of all) {
	const context = this.resolveFiring(workflow, def, f, arts, modifier, readyOptions ?? {
	  revision: 'legacy', legacyMappings: capabilityMappings, rewrites: capabilityRewrites, crewStamps, matchModes,
	});
	contexts.set(f, context);
	const matches = step.executor === 'command' && commandClaims !== undefined
	  ? commandClaims(workflow, step.name)
	  : claimMatches(context.capabilities, capabilities, context.matchModes);
	if (typeof matches !== 'boolean') throw new Error('command claim predicate must return a synchronous boolean');
	if (matches) stepFirings.push(f);
        else defer(f, 'capability-mismatch');
      }
      if (stepFirings.length === 0) continue;

      const latest = this.store.latestRun(workflow, step.name);
      if (latest && now - latest.createdAt < step.cadenceSecs * 1000) {
        for (const f of stepFirings) defer(f, 'cadence');
        continue;
      }

      const used = this.store.countRuns(workflow, step.name, midnight);
      const budget = Math.max(0, step.maxRunsPerDay - used);
      const slots = Math.min(step.parallel, budget);

      // binding constraint for firings beyond the slots: budget is tighter (incl.
      // budget === 0) → daily-budget; otherwise the concurrency cap → parallel-cap.
      const beyondReason: DeferredReason = budget < step.parallel ? 'daily-budget' : 'parallel-cap';

      if (readyOptions) {
	// A bounded scan exposes every individually claimable choice. It must
	// not reserve the first map key while suppressing a preferred sibling.
	const active = this.store.listTasks(workflow).filter(t => t.step === step.name && this.taskFresh(workflow, t.step, t.key, now, def)).length;
	for (const f of stepFirings) {
	  if (this.taskFresh(workflow, f.step, f.key, now, def)) defer(f, 'in-flight');
	  else if (budget === 0) defer(f, 'daily-budget');
	  else if (active >= step.parallel) defer(f, 'parallel-cap');
	  else selected.push(f);
	}
      } else {
	for (const f of stepFirings.slice(0, slots)) selected.push(f);
	for (const f of stepFirings.slice(slots)) defer(f, beyondReason);
      }
    }

    return { selected, deferred };
  }

  /** Return the effective reap TTL for a step — per-step override or engine default. */
  private effectiveTtl(step?: StepDef): number {
    return step?.reapTtlMs ?? this.reapTtlMs;
  }

  /**
   * A3 (REL-8): return the effective max total lease lifetime for a step, or
   * `undefined` when no cap is configured. Per-step `maxLease` overrides the
   * engine option; when both are unset there is no cap (heartbeats extend the
   * lease indefinitely). Uses `??` (not `||`) so an explicit `0` stays a cap.
   */
  private effectiveMaxLease(step?: StepDef): number | undefined {
    return step?.maxLeaseMs ?? this.maxLeaseMs;
  }

  /**
   * Classify a claimed task's liveness against the two independent bounds, so a
   * reap can report WHY a lease was cleared:
   * - `heartbeat-lost` — the anchor rule lapsed: `now - max(claimedAt,
   *   heartbeatAt) > ttl`. The job went silent (or never beat).
   * - `max-lease-exceeded` — the anchor rule still holds (a live, beating job)
   *   but a CONFIGURED `maxLease` cap has been exceeded: `now - claimedAt >
   *   maxLease`. Only reachable when `maxLease !== undefined`.
   * - `fresh` — neither bound violated.
   *
   * Precedence: `heartbeat-lost` wins when both bounds lapse — if the job was
   * not alive under the anchor rule, reporting `max-lease-exceeded` would wrongly
   * suggest the cap killed a healthy job. The cap reason is reported only for a
   * still-beating lease. The clamp is measured off the ORIGINAL `claimedAt` of
   * the current claim; after a reap + re-claim it re-anchors to the new claim.
   */
  private staleness(
    task: { claimedAt?: number; heartbeatAt?: number },
    now: number,
    ttl: number,
    maxLease: number | undefined,
  ): 'fresh' | 'heartbeat-lost' | 'max-lease-exceeded' {
    const anchor = task.heartbeatAt !== undefined && task.heartbeatAt > (task.claimedAt ?? 0)
      ? task.heartbeatAt
      : (task.claimedAt ?? 0);
    if (now - anchor > ttl) return 'heartbeat-lost';
    // A3 clamp: total lifetime since the original claim may not exceed a
    // CONFIGURED maxLease. Unset (undefined) = no cap. `0` is a real (if silly)
    // cap, so test `!== undefined`, not truthiness.
    if (maxLease !== undefined && task.claimedAt !== undefined && now - task.claimedAt > maxLease) {
      return 'max-lease-exceeded';
    }
    return 'fresh';
  }

  /**
   * Unified liveness predicate: returns true if the task's claim is still fresh.
   * Thin wrapper over {@link staleness} — see it for the anchor rule and the
   * opt-in max-lease clamp. A heartbeating run is never falsely reaped after the
   * global TTL (anchor rule), and only a configured `maxLease` can reap a
   * still-beating lease.
   */
  private isClaimFresh(
    task: { claimedAt?: number; heartbeatAt?: number },
    now: number,
    ttl: number,
    maxLease: number | undefined,
  ): boolean {
    return this.staleness(task, now, ttl, maxLease) === 'fresh';
  }

  /** Claim a firing's lease via CAS, snapshot the fingerprint, open a run. */
  private claim(
    workflow: string,
    def: WorkflowDef,
    f: Firing,
    arts: ArtifactMap,
    now: number,
    modifier?: string,
    resolved?: ResolvedStepContext,
  ): Order | 'in-flight' | DeferredClaim | null {
    const existing = this.store.getTask(workflow, f.step, f.key);
    if (existing && existing.status === 'claimed') {
      const run = existing.run ? this.store.getRun(existing.run) : undefined;
      const stepDef = def.steps.find((l) => l.name === f.step);
      const ttl = this.effectiveTtl(stepDef);
      const maxLease = this.effectiveMaxLease(stepDef);
      const fresh =
        !!run &&
        run.outcome === undefined &&
        (existing.claimedAt === undefined || this.isClaimFresh(existing, now, ttl, maxLease));
      if (fresh) return 'in-flight'; // genuinely in flight — don't double-claim
    }

    const runId = randId('run');
    const fp = computeFingerprint(arts, f.inputs);
    // Build the order BEFORE inserting the run so the flattened packet lands in
    // the SAME INSERT that creates the run row (§8 / Gap 1). buildOrder is
    // store-pure — it reads `def`, the in-memory `arts` map, and the firing, and
    // writes nothing — so reordering it ahead of insertRun changes no semantics.
    // Artifacts are overwritten in place (UNIQUE(workflow,path), putArtifact ON
    // CONFLICT DO UPDATE, no history table), so the issued order is unrecoverable
    // later unless captured here; this persisted packet is the replay/eval/paper
    // trail record (buildOrder is deterministic modulo run id).
    // §7: the modifier THIS offer composes with — the run's, or the step's
    // escalation target. Recomputed here rather than passed down from
    // `applySchedule` so the offer and the filter read the same function on the
    // same in-tx `arts` snapshot; nothing between them can move.
    const routing = this.routingFor(this.step(def, f.step), f, arts, modifier);
    const order = this.buildOrder(def, workflow, runId, f, arts, fp, routing, resolved);
    if (typeof order === 'object' && 'deferred' in order) return order;
    // One history record per rejection episode. Written HERE, not in
    // `buildOrder` (which is store-pure) and not on the deferred path (an offer
    // that never became an order promoted nothing). Idempotence is the store's:
    // the row id is derived from the episode, so the recomputation this rule
    // performs on every subsequent offer of the same episode inserts nothing.
    if (routing.escalation) this.recordEscalation(workflow, f, routing.escalation, now);
    // Stamp the run with the tick's clock so cadence/budget compare on one clock.
    this.store.insertRun(runId, { workflow, step: f.step, key: f.key, fingerprint: fp, order, ...(f.cause ? { cause: f.cause } : {}) }, now);
    // The private prior-version record belongs to this claim, not to the
    // mutable owed target in order.v1. The same in-transaction artifact map
    // supplied buildOrder, so a concurrent commit cannot move either reading.
    for (const path of f.outputs) {
      this.store.recordClaimPriorVersion(runId, path, arts.get(path)?.version ?? 0);
    }
    this.store.putTask({
      workflow,
      step: f.step,
      key: f.key,
      status: 'claimed',
      run: runId,
      claimedAt: now,
      attempts: existing?.attempts ?? 0,
    });
    // The persisted native claim retains this witness. Tick and claimReady
    // return the same frozen v1 projection as the persisted-order CLI read.
    return publicOrderV1(order);
  }

  /**
   * Build the reference-mode order for a firing (WP-B1). Carries the pinned
   * snapshot's `defDigest` plus routing/reference fields, dynamic `consumes`
   * values, and dynamic `owes` feedback — but NEVER authored prompt or
   * command text, and no `owes[].acceptance` (the lifecycle state is dynamic
   * engine state, not instructions). The digest comes from the instruction
   * source's identity for the exact `def` passed in — the pinned snapshot
   * from `defFor(workflow)`, never a fresh name lookup — and that same
   * snapshot is registered under the digest (a side effect of `digestOf`),
   * so the order stays resolvable after the live definition map changes.
   */
  private buildOrder(
    def: WorkflowDef,
    workflow: string,
    runId: string,
    f: Firing,
    arts: ArtifactMap,
    consumedFingerprint: Fingerprint,
    routing: { modifier?: string; escalation?: EscalationRecord } = {},
    resolved?: ResolvedStepContext,
  ): ClaimOrder | DeferredClaim {
    const step = this.step(def, f.step);
    const consumes: Record<string, unknown> = {};
    for (const p of f.inputs) {
      const a = arts.get(p);
      if (a?.value !== undefined) consumes[p] = a.value;
    }

    const unresolved = (detail: string): DeferredClaim => {
      const deferred: DeferredFiring = {
        step: f.step,
        key: f.key,
        inputs: f.inputs,
        outputs: f.outputs,
        reason: 'workdir-unresolved',
        detail,
      };
      if (f.index !== undefined) deferred.index = f.index;
      return { deferred };
    };

    let resolvedWorkdir: string | undefined;
    let claimWorkdirInputV1: ClaimWorkdirInputV1 | undefined;
    if (step.workdirFrom !== undefined) {
      const parsed = parseWorkdirFrom(step.workdirFrom, step.consumes, def.inputs.map((i) => i.name));
      if (!parsed) {
        return unresolved(
          `workdirFrom '${step.workdirFrom}': expected a consumed or declared-input stem followed by a non-empty dotted value path`,
        );
      }
      if (parsed.mode !== 'plain') {
        return unresolved(`workdirFrom '${step.workdirFrom}': source stem '${parsed.stem}' is not a plain consume`);
      }

      // A CONSUMED stem reads out of the firing's resolved consume map, exactly
      // as before. An INPUT stem the step does not consume is not in that map,
      // so it reads out of the instance's artifact table instead.
      //
      // The green check is what makes this an ordering edge without a consume.
      // `unresolved` defers the firing rather than failing it, so a step whose
      // workdir comes from a still-owed input simply is not offered yet and is
      // reconsidered on the next tick — the same wait a consume would have
      // produced, without putting the value in `order.consumes` (where the
      // command launch gate would hard-refuse it for having no producer
      // signature: a human seed has none). See `paths.ts`'s parseWorkdirFrom
      // header for why an input-authored cwd is admissible at all.
      let value: unknown;
      if (parsed.source === 'consume') {
        value = consumes[parsed.stem];
      } else {
        const art = arts.get(parsed.stem);
        if (art === undefined || art.acceptance !== 'green') {
          return unresolved(
            `workdirFrom '${step.workdirFrom}': input '${parsed.stem}' is not green yet`,
          );
        }
		if (!Number.isSafeInteger(art.version) || art.version < 1
		  || !Object.hasOwn(art, 'value')) {
		  return unresolved(`workdirFrom '${step.workdirFrom}': input '${parsed.stem}' has no claimable version/value`);
		}
		claimWorkdirInputV1 = { stem: parsed.stem, version: art.version, present: true };
        value = art.value;
      }
      const segments = parsed.path.split('.');
      for (let i = 0; i < segments.length; i++) {
        const segment = segments[i]!;
        const pathAt = segments.slice(0, i + 1).join('.');
        if (value === undefined) {
          return unresolved(`workdirFrom '${step.workdirFrom}': value at '${pathAt}' is undefined`);
        }
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
          return unresolved(`workdirFrom '${step.workdirFrom}': value at '${pathAt}' is not an object`);
        }
        if (!Object.prototype.hasOwnProperty.call(value, segment)) {
          return unresolved(`workdirFrom '${step.workdirFrom}': value at '${pathAt}' is undefined`);
        }
        value = (value as Record<string, unknown>)[segment];
      }
      if (typeof value !== 'string' || value.trim().length === 0) {
        return unresolved(`workdirFrom '${step.workdirFrom}': value at '${parsed.path}' must be a non-empty string`);
      }
      resolvedWorkdir = value;
    } else if (step.workdir !== undefined) {
      resolvedWorkdir = step.workdir;
    }

    // Digest registration is part of emitting an order. Keep it after dynamic
    // workdir resolution so an unresolved firing does not register an order
    // identity or reach the run insert below.
    const defDigest = this.instructionSource.digestOf(def);
    const owes = f.outputs.map((p) => {
      const a = arts.get(p);
      const declared = owedSchema(step, p);
      const reasons = a?.reasons ?? [];
      return {
        path: p,
        ...(declared !== undefined
          ? { schema: declared.schema, schemaAppliesTo: declared.appliesTo }
          : {}),
        // The TARGET version this claim's next successful producer commit will
        // land, not the currently-committed one: `green()` writes
        // `art.version + 1`, so that is the version a consumer will later see
        // and check a submission proof against. Issued by the engine inside the
        // claim transaction and persisted with the order.
        //
        // The target stays correct across every in-claim retry that does NOT
        // move the artifact — the schema reject and the artifact-bind reject in
        // `green()` leave the run open without bumping `version`. A judgment or
        // human reject also leaves the claim open, but it FOLLOWS a commit that
        // already bumped the artifact, so the frozen target is one behind from
        // that point on. `restampOwedTarget` re-stamps it at the reject site
        // for exactly that case; see its doc comment. A stale target that
        // escaped anyway fails the consumer's version check — a refusal, never
        // an admitted unverified value.
        version: (a?.version ?? 0) + 1,
        judgmentRejects: a?.judgmentRejects ?? 0,
        schemaRejects: a?.schemaRejects ?? 0,
        reasons,
        // The value the path already holds, but ONLY on a re-offer that
        // follows a refusal. With an empty reason thread there is no feedback
        // for a previous value to be feedback ON, so projecting it would put
        // an artifact-sized payload on every ordinary first offer and buy
        // nothing. `undefined` is "no value" here, the same reading `consumes`
        // above gives it. See the field's contract in `types.ts` -- in
        // particular that this is the REFUSED value only after a judgment or
        // human reject, since a schema reject never committed one.
        ...(reasons.length > 0 && a?.value !== undefined
          ? { previousValue: a.value }
          : {}),
      };
    });
    const order: ClaimOrder = {
      run: runId,
      workflow,
      step: f.step,
      key: f.key,
      defDigest,
      inputs: f.inputs,
      outputs: f.outputs,
      ...(resolvedWorkdir !== undefined ? { workdir: resolvedWorkdir } : {}),
      ...(claimWorkdirInputV1 !== undefined ? { claimWorkdirInputV1 } : {}),
      consumes,
      consumedFingerprint: { ...consumedFingerprint },
      owes,
    };
    if (f.index !== undefined) order.index = f.index;
    // The routing snapshot of THIS offer. `capabilities` is the mapped-then-
    // composed list — absent on a capability-silent step, since there is
    // nothing to map or compose onto. A mapping substitutes the org's own
    // capability name for the authored one before the modifier is attached, so
    // one entry covers every grade the step can be offered at; the authored
    // name stays recoverable through `defDigest`, which pins the def that wrote
    // it. `modifier` is stamped whenever the offer carries one, even for a
    // capability-silent step, so the brief can surface the grade of service
    // regardless of how the step routes; on an escalated offer it is the
    // escalation target, and `escalated` marks it as such so the hub does not
    // have to diff it against the run record. A claimed order is never
    // recomposed: composition happens per offer, and this record is what the
    // shift resolved against.
    const context = resolved ?? this.resolveFiring(workflow, def, f, arts, routing.modifier, { revision: 'legacy' });
    const { capabilities: offered, reroutedFrom, crews } = context;
    if (offered.length > 0) order.capabilities = [...offered];
    if (crews.length > 0) order.crews = [...crews];
    // Only when a rewrite actually fired. `reroutedFrom` is absent on every
    // ordinary offer, so its presence alone tells a reader the order is not
    // running on the capability its def asked for.
    if (reroutedFrom !== undefined) order.reroutedFrom = [...reroutedFrom];
    if (routing.modifier !== undefined) order.modifier = routing.modifier;
    if (routing.escalation !== undefined) order.escalated = true;
    if (step.model !== undefined) order.model = step.model;
    if (step.executor !== undefined) order.worker = step.executor;
    if (step.judges !== undefined) order.judge = step.judges;
    if (step.spec !== undefined) order.spec = step.spec;
    if (step.x !== undefined) order.x = step.x;
    if (f.cause !== undefined) order.cause = f.cause;
    return order;
  }

  /**
   * Resolve an order's static instructions through the SAME `(defDigest,
   * step, key)` boundary {@link Engine.resolver} uses: exact authored prompt
   * and command bytes (plus source-owned acceptance when the source carries
   * it), with the runtime placeholders materialized in the prompt. Purely a
   * read — never mutates the stored/emitted order, and never re-embeds text
   * on it. Throws `UnknownDefDigestError` when no verified record exists for
   * the order's digest — before any caller can execute a prompt or command.
   */
  resolveOrder(order: Order): ResolvedInstructions {
    return this.resolver.resolveOrder(order);
  }

  /** Return the binding declaration that owns this artifact path, if any. */
  private artifactBind(def: WorkflowDef, art: ArtifactData): ArtifactBind | undefined {
    const step = def.steps.find((candidate) => candidate.name === art.producer);
    if (step === undefined) return undefined;
    const element = parseElement(art.path);
    if (element !== null) {
      return step.produces.find(
		(produce) => produce.kind === 'map'
		  && produce.stem === element.stem
		  && produce.suffix === element.suffix,
      )?.bind;
    }
    return step.produces.find(
      (produce) => produce.kind === 'singleton' && produce.stem === art.path,
    )?.bind;
  }

  /** Resolve a declared dot-path of object keys against an accepted artifact value. */
  private boundValue(path: string, bind: ArtifactBind, acceptedValue: unknown): unknown {
    let current: unknown = acceptedValue;
    for (const key of bind.from.split('.')) {
      if (
				current === null ||
				typeof current !== 'object' ||
				Array.isArray(current) ||
				!Object.prototype.hasOwnProperty.call(current, key)
      ) {
				throw new Error(`artifact '${path}' bind.from '${bind.from}' cannot be resolved from its accepted value`);
      }
      current = (current as Record<string, unknown>)[key];
    }
    return current;
  }

  /**
   * The bind-time and reject-time modifier gate: membership in the def's
   * declared `modifiers` set, and nothing else — byte for byte the rule the
   * start path applies in `createInstanceInTx`. One value cannot be legal to
   * start a run with and illegal to bind.
   *
   * `def` here is the PINNED snapshot, so the vocabulary checked is the one
   * stamped on this run, not a later republish.
   *
   * The SHAPE of a name is constrained where a name is authored:
   * `parseModifiers` in `src/defs.ts` refuses an empty name, a name containing
   * whitespace, a name containing `MODIFIER_SEPARATOR`, and a duplicate.
   * Re-testing shape here is what split the vocabulary in the first place — a
   * value the parser admitted and `start_run` accepted, refused at bind.
   */
  private assertBoundModifier(def: WorkflowDef, value: unknown): asserts value is string {
    const declared = def.modifiers ?? [];
    if (typeof value !== 'string' || !declared.includes(value)) {
      const rendered = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
      throw new ModifierRefusalError(def.name, rendered, declared);
    }
  }

  /** Validate extraction before an acceptance branch changes an artifact. */
  private validateArtifactBind(def: WorkflowDef, art: ArtifactData, acceptedValue: unknown): void {
    const bind = this.artifactBind(def, art);
    if (bind === undefined) return;
    const value = this.boundValue(art.path, bind, acceptedValue);
    if (bind.to === 'modifier') this.assertBoundModifier(def, value);
  }

  /**
   * Persist a declared instance-routing write and its single artifact-level
   * audit event. Call only from an already-accepted branch inside its tx.
   */
  private applyArtifactBind(
    workflow: string,
    def: WorkflowDef,
    art: ArtifactData,
    acceptedValue: unknown,
    now: number,
  ): void {
    const bind = this.artifactBind(def, art);
    if (bind === undefined) return;
    const value = this.boundValue(art.path, bind, acceptedValue);
    const routing = this.store.getWorkflow(workflow);
    if (routing === undefined) throw new Error(`cannot bind routing for unknown workflow '${workflow}'`);
    let prior: unknown;
    if (bind.to === 'modifier') {
      this.assertBoundModifier(def, value);
      prior = routing.modifier;
      this.store.setWorkflowRouting(workflow, { modifier: value });
    } else {
      const key = bind.to.slice('meta.'.length);
      prior = routing.meta?.[key];
      this.store.setWorkflowRouting(workflow, { meta: { [key]: value } });
    }
    this.store.recordArtifactEvent({
      workflow,
      path: art.path,
      version: 0,
      action: BIND_ACTION,
      actor: 'engine',
      dedupe: `${BIND_ACTION}:${art.path}:v${art.version}`,
      timestamp: now,
      reason: `artifact '${art.path}' bound ${bind.to}`,
      // JSON has no undefined value, so null faithfully records an unbound
      // target while preserving both sides of every accepted routing write.
      metadata: { from: prior ?? null, to: value },
    });
  }

  // ---- producer commits ------------------------------------------------------

  /**
   * Commit a singleton/map output green — or born-reject it if an input moved.
   *
   * §24 actor discrimination, by `run`:
   *   - `run === 'human'` — the §4.11 override. No lease, no CAS: a human
   *     `green` on any artifact (in particular a `submitted` one) is a full
   *     bypass of the sign-off ledger, `submitted → green` immediately, and
   *     in-flight judge orders for that submission die on their own §4.6 CAS
   *     check the next time they try to verdict (the stem is no longer
   *     `submitted` at their fingerprinted version).
   *   - a real run whose step is a synthesized judge step (`step.judges`) —
   *     this is a judge verdict against the *judged* stem (`step.judges`),
   *     not a produce of the judge step's own (it has none). Judge-variant CAS
   *     (§4.6): the judged stem must still be `submitted` at the version this
   *     judge's run fingerprinted at claim time. Records the ledger slot; only
   *     flips `submitted → green` once every active judge has signed the
   *     current version. Terminal is applied here (§4.8), not at producer
   *     commit, when the produce has judges.
   *   - a real run whose step is the artifact's actual producer — today's
   *     path, with one addition: if the produce has active `judges:`, the
   *     commit lands `submitted` (not `green`), clears any stale `approvals`
   *     ledger from a prior submission (§4.4), and defers `terminal` to
   *     judge-approve time instead of applying it here.
   */
  green(
    workflow: string,
    run: string,
    path: string,
    value: Record<string, unknown>,
    opts: { terminal?: boolean } = {},
  ): CommitResult {
    const { def, modifier } = this.instanceFor(workflow);
    if (run === 'human') {
      const result = this.store.tx((): CommitResult => {
        const arts = this.artMap(workflow);
        const art = arts.get(path);
        if (!art) throw new Error(`cannot green unknown artifact: ${path}`);
        // §26: a human bypass is still subject to group exclusivity — it must
        // not be able to land a second winner alongside an already-green sibling.
        const groupCas = this.groupCasCheck(def, arts, art);
        if (groupCas.rejected) {
          this.settle(workflow, def);
          return { path, outcome: 'group-rejected', reason: groupCas.reason };
        }
        // §18: a human bypass still lands a value downstream consumers assume
        // is schema-valid (and which can later crash e.g. maintainCalls child
        // seeding), so enforce the same produce schema the producer-commit path
        // enforces (below). Unlike that path, there is no lease/retry loop to
        // protect here — a schema-invalid human green is a hard refusal (thrown
        // Error), not a schemaRejects-bumping soft one: no version bump, artifact
        // left untouched. The judge bypass (§24.6) is untouched by this check.
        const humanSchema = this.produceSchema(def, art);
        if (humanSchema !== undefined) {
          const check = validateValue(humanSchema, value);
          if (!check.valid) {
            throw new Error(`human green for '${path}' failed schema: ${summarizeIssues(check.issues)}`);
          }
        }
        const req = requiredInputs(def, arts, art);
        const next: ArtifactData = {
          ...art,
          acceptance: 'green',
          version: art.version + 1,
          value,
          fingerprint: computeFingerprint(arts, req),
          approvals: undefined,
        };
        const producer = def.steps.find((l) => l.name === art.producer);
        if (opts.terminal || producer?.terminal) next.terminal = true;
				this.validateArtifactBind(def, next, value);
	this.store.putArtifact(next, { action: 'green', actor: 'human', reason: 'human green' });
				this.applyArtifactBind(workflow, def, next, value, nowMs());
        this.settle(workflow, def);
        return { path, outcome: 'green' };
      });
      this.fire({ type: 'commit', workflow, run, path: result.path, action: 'green', outcome: result.outcome });
      this.fireSettled(workflow);
      this.triggerParentIfChild(workflow);
      return result;
    }

    const result = this.store.tx((): CommitResult => {
      const r = this.openRun(workflow, run);
      const runStep = def.steps.find((l) => l.name === r.step);
      const arts = this.artMap(workflow);

      // §24: a judge-step actor's `green` targets the judged stem, not an
      // output of its own (judge steps declare `produces: []`).
      if (runStep?.judges) {
        const judgedStem = runStep.judges;
        const judged = arts.get(judgedStem);
	const activeJudges = activeJudgesForStem(def, judgedStem, modifier);
	if (!activeJudges.some((judge) => judge.name === judgeNameOf(runStep))) {
	  this.releaseLeaseOnBornReject(workflow, run);
	  this.settle(workflow, def);
	  return {
	    path: judgedStem,
	    outcome: 'born-rejected',
	    reason: `judge '${judgeNameOf(runStep)}' is inactive for the current workflow modifier`,
	  };
	}
        const cas = this.judgeCasCheck(judged, judgedStem, r.fingerprint ?? {});
        if (cas.moved) {
          this.releaseLeaseOnBornReject(workflow, run);
          this.settle(workflow, def);
          return { path: judgedStem, outcome: 'born-rejected', reason: cas.reason };
        }
        const art = judged as ArtifactData; // judgeCasCheck guarantees submitted (non-null)
        const jName = judgeNameOf(runStep);
        const approvals = { ...(art.approvals ?? {}), [jName]: art.version };
	const judgeNames = activeJudges.map((judge) => judge.name);
        const allApproved = judgeNames.every((jn) => approvals[jn] === art.version);
        if (allApproved) {
          // §26: the last judge's approve is the moment this stem would go
          // green — gate it on group exclusivity exactly like a plain commit.
          const groupCas = this.groupCasCheck(def, arts, art);
          if (groupCas.rejected) {
            this.settle(workflow, def);
            return { path: judgedStem, outcome: 'group-rejected', reason: groupCas.reason };
          }
          const producer = def.steps.find((l) => l.name === art.producer);
          const next: ArtifactData = { ...art, acceptance: 'green', approvals };
          if (producer?.terminal) next.terminal = true;
					this.validateArtifactBind(def, next, art.value);
	  this.store.putArtifact(next, { action: 'judge-approved', actor: jName, reason: 'all judges approved' });
					this.applyArtifactBind(workflow, def, next, art.value, nowMs());
          this.settle(workflow, def);
          return { path: judgedStem, outcome: 'green' };
        }
	this.store.putArtifact({ ...art, approvals }, { action: 'judge-approved', actor: jName, reason: 'judge approved' });
        this.settle(workflow, def);
        return { path: judgedStem, outcome: 'approved' };
      }

      const art = arts.get(path);
      if (!art) throw new Error(`cannot green unknown artifact: ${path}`);

      // §26: a producer commit that would land green (no judges gating it) is
      // subject to group exclusivity — a judged produce defers this check to
      // the judge-approve branch above, since that's the actual green moment.
      // This runs before CAS/schema (same "check first, don't mutate on
      // refusal" ordering as the other structural refusal checks, and as the
      // human-bypass/judge-approve branches above): a losing sibling must be
      // refused as 'group-rejected' without bumping the schema-stall counter,
      // even when its value also happens to be schema-invalid.
      const judgeNames = activeJudgesForStem(def, art.path, modifier).map((judge) => judge.name);
      const hasJudges = judgeNames.length > 0;
      if (!hasJudges) {
        const groupCas = this.groupCasCheck(def, arts, art);
        if (groupCas.rejected) {
          this.settle(workflow, def);
          return { path, outcome: 'group-rejected', reason: groupCas.reason };
        }
      }

      const req = requiredInputs(def, arts, art);
      const cas = this.casCheck(arts, req, r.fingerprint ?? {});
      if (cas.moved) {
        this.bornReject(art, cas.moved, cas.reason);
        this.releaseLeaseOnBornReject(workflow, run);
        this.settle(workflow, def);
        return { path, outcome: 'born-rejected', reason: cas.reason };
      }

      // §18: enforce the declared output schema *before* greening. A malformed
      // value is refused (not greened) and bumps the schema-stall counter. The
      // run/lease is left open, so the worker can correct and re-`green` on the
      // same run; the per-artifact counter is the real (unbypassable) bound.
      const schema = this.produceSchema(def, art);
      if (schema !== undefined) {
        const check = validateValue(schema, value);
        if (!check.valid) {
          const text = `schema validation failed: ${summarizeIssues(check.issues)}`;
          this.store.putArtifact({
            ...art,
            acceptance: 'rejected',
            schemaRejects: art.schemaRejects + 1,
            reasons: [...art.reasons, reason('schema-reject', 'validation', 'engine', text, art.version)],
          });
          this.settle(workflow, def);
          return { path, outcome: 'schema-rejected', reason: text, issues: check.issues };
        }
      }
      try {
				this.validateArtifactBind(def, art, value);
      } catch (e) {
				const text = `artifact bind validation failed: ${e instanceof Error ? e.message : String(e)}`;
				this.store.putArtifact({
					...art,
					acceptance: 'rejected',
					schemaRejects: art.schemaRejects + 1,
					reasons: [...art.reasons, reason('schema-reject', 'validation', 'engine', text, art.version)],
				});
				this.settle(workflow, def);
				return { path, outcome: 'schema-rejected', reason: text };
      }

      // §24 §4.4/§4.8: when this produce has active judges, the commit lands
      // `submitted` (not `green`) and the version bumps here — CAS re-arms on
      // resubmission, not on judge-approve. `approvals` resets so a prior
      // submission's sign-offs never leak onto a fresh version. Terminal is
      // deferred to judge-approve time (handled in the runStep?.judges branch
      // above), so it is deliberately NOT applied here when judges are declared.
      const next: ArtifactData = {
        ...art,
        acceptance: hasJudges ? 'submitted' : 'green',
        version: art.version + 1,
        value,
        fingerprint: computeFingerprint(arts, req),
        approvals: undefined,
      };
      // A destructive completion (e.g. a merge) is terminal: once green it can
      // never be re-armed by the forward cascade (§15.2). A step may declare its
      // output terminal in its definition, or the caller may force it per-commit.
      const producer = def.steps.find((l) => l.name === art.producer);
      if (!hasJudges && (opts.terminal || producer?.terminal)) next.terminal = true;
	this.store.putArtifact(next, {
	  action: hasJudges ? 'submitted' : 'produced',
	  actor: r.step,
	  reason: hasJudges ? 'submitted for judgment' : 'producer green',
	});
      if (!hasJudges) this.applyArtifactBind(workflow, def, next, value, nowMs());
      this.settle(workflow, def);
      return { path, outcome: hasJudges ? 'submitted' : 'green' };
    });
    this.fire({ type: 'commit', workflow, run, path: result.path, action: 'green', outcome: result.outcome });
    if (result.outcome === 'born-rejected') {
      this.fire({ type: 'closed', workflow, run, outcome: 'released' });
    }
    this.fireSettled(workflow);
    // M2B cascade-up prompt: if this workflow has a producedBy link, trigger parent maintainCalls.
    this.triggerParentIfChild(workflow);
    return result;
  }

  /**
   * A collection producer emits elements, accreting after the highest existing
   * index. CAS'd against the producer's plain inputs; a moved input born-rejects
   * the seal instead of emitting.
   */
  emit(
    workflow: string,
    run: string,
    items: Array<{ value: Record<string, unknown>; index?: number }>,
    options: { stem?: string } = {},
  ): EmitResult {
    const def = this.defFor(workflow);
    let stem = '';
    const result = this.store.tx((): EmitResult => {
      const r = this.openRun(workflow, run);
      const step = this.step(def, r.step);
      stem = this.collectionStemForRun(step, r, options.stem);
      const arts = this.artMap(workflow);

      const req = plainConsumes(step).map((c) => c.stem);
      const cas = this.casCheck(arts, req, r.fingerprint ?? {});
      if (cas.moved) {
        const seal = arts.get(sealPath(stem));
        if (seal) this.bornReject(seal, cas.moved, cas.reason);
        this.releaseLeaseOnBornReject(workflow, run);
        this.settle(workflow, def);
        return { outcome: 'born-rejected', created: [], reason: cas.reason };
      }

      // §11.1: once the seal is green the collection is complete — the offer
      // side never offers collection work again, so a late `emit` on a still
      // -open lease is refused rather than silently growing a "complete" set.
      // Check first, don't mutate on refusal (mirrors green()'s group check):
      // no counters bumped, no artifacts touched, lease stays open so the run
      // can still close.
      const sealForGreenCheck = arts.get(sealPath(stem));
      if (sealForGreenCheck && isGreen(sealForGreenCheck)) {
        return {
          outcome: 'sealed-rejected',
          created: [],
          reason: `collection ${stem} is sealed: seal green = set complete (§11.1)`,
        };
      }

      // §18: every emitted element must satisfy the collection's declared schema.
      // The check is atomic — one bad item accretes nothing and bumps the seal's
      // schema-stall counter — so a producer can't half-fill a collection with
      // malformed members and the run can correct and re-emit on the same lease.
      const schema = step.produces.find((p) => p.kind === 'collection' && p.stem === stem)?.schema;
      if (schema !== undefined) {
        for (let i = 0; i < items.length; i++) {
          const check = validateValue(schema, items[i]!.value);
          if (!check.valid) {
            // The seal is materialized for every collection producer (pendingOwed),
            // so an open `emit` run always has one; its absence is a broken
            // invariant, not a soft path — surface it rather than silently
            // dropping the schema-stall bump and corrupting liveness.
            const seal = arts.get(sealPath(stem));
            if (!seal) throw new Error(`collection seal missing for ${stem}`);
            const text = `schema validation failed (item ${i}): ${summarizeIssues(check.issues)}`;
            this.store.putArtifact({
              ...seal,
              acceptance: 'rejected',
              schemaRejects: seal.schemaRejects + 1,
              reasons: [...seal.reasons, reason('schema-reject', 'validation', 'engine', text, seal.version)],
            });
            this.settle(workflow, def);
            return { outcome: 'schema-rejected', created: [], reason: text, issues: check.issues };
          }
        }
      }

      const occupied = new Set<number>();
      for (const a of arts.values()) {
        const el = parseElement(a.path);
        if (el && el.stem === stem) occupied.add(el.index);
      }

      const explicitIndices = new Set<number>();
      for (let i = 0; i < items.length; i++) {
        const idx = items[i]!.index;
        if (idx === undefined) continue;
        if (typeof idx !== 'number' || !Number.isSafeInteger(idx) || idx < 0) {
          throw new Error(`emit item ${i} index must be a non-negative safe integer (got ${String(idx)})`);
        }
        if (occupied.has(idx)) {
          throw new Error(`emit item ${i} index ${idx} is already used for collection '${stem}'`);
        }
        if (explicitIndices.has(idx)) {
          throw new Error(`emit item ${i} duplicates explicit index ${idx} in the same emit call`);
        }
        explicitIndices.add(idx);
      }

      const used = new Set<number>([...occupied, ...explicitIndices]);
      let next = nextIndex(arts, stem);
      const resolvedIndices: number[] = [];
      for (const item of items) {
        if (item.index !== undefined) {
          resolvedIndices.push(item.index);
        } else {
          while (used.has(next)) next++;
          resolvedIndices.push(next);
          used.add(next);
          next++;
        }
      }

      const fp = computeFingerprint(arts, req);
      const created: string[] = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i]!;
        const p = elementPath(stem, resolvedIndices[i]!);
        this.store.putArtifact({
          workflow,
          path: p,
          producer: r.step,
          acceptance: 'green',
          version: 1,
          value: item.value,
          fingerprint: fp,
          reasons: [],
          judgmentRejects: 0,
          schemaRejects: 0,
        }, { action: 'produced', actor: r.step, reason: 'collection item emitted' });
        created.push(p);
      }
      this.settle(workflow, def);
      return { outcome: 'emitted', created };
    });
    this.fire({ type: 'commit', workflow, run, path: stem, action: 'emit', outcome: result.outcome });
    if (result.outcome === 'born-rejected') {
      this.fire({ type: 'closed', workflow, run, outcome: 'released' });
    }
    this.fireSettled(workflow);
    return result;
  }

  /** Green a collection's seal — the producer's "I am done emitting" signal. */
  seal(workflow: string, run: string, value: Record<string, unknown> = {}, options: { stem?: string } = {}): CommitResult {
    const def = this.defFor(workflow);
    const result = this.store.tx((): CommitResult => {
      const r = this.openRun(workflow, run);
      const step = this.step(def, r.step);
      const stem = this.collectionStemForRun(step, r, options.stem);
      const arts = this.artMap(workflow);
      const sealP = sealPath(stem);
      const sealArt = arts.get(sealP);
      if (!sealArt) throw new Error(`no seal artifact for ${stem}`);

      const req = plainConsumes(step).map((c) => c.stem);
      const cas = this.casCheck(arts, req, r.fingerprint ?? {});
      if (cas.moved) {
        this.bornReject(sealArt, cas.moved, cas.reason);
        this.releaseLeaseOnBornReject(workflow, run);
        this.settle(workflow, def);
        return { path: sealP, outcome: 'born-rejected', reason: cas.reason };
      }
      this.store.putArtifact({
        ...sealArt,
        acceptance: 'green',
        version: sealArt.version + 1,
        value,
        fingerprint: computeFingerprint(arts, req),
      }, { action: 'sealed', actor: r.step, reason: 'collection sealed' });
      this.settle(workflow, def);
      return { path: sealP, outcome: 'green' };
    });
    this.fire({ type: 'commit', workflow, run, path: result.path, action: 'seal', outcome: result.outcome });
    if (result.outcome === 'born-rejected') {
      this.fire({ type: 'closed', workflow, run, outcome: 'released' });
    }
    this.fireSettled(workflow);
    return result;
  }

  // ---- consumer invalidation -------------------------------------------------

  /**
   * Judgment reject (§4): a consumer says "fix it". Re-arms the producer.
   *
   * §24 §4.6: when `by` names a judge step, this is a judge *verdict*, not an
   * ordinary consumer invalidation — it must pass through the same
   * `judgeCasCheck` staleness guard as a judge's `green()` approve (§24.4).
   * Without it, a judge order that outlives a sibling judge's reject, a
   * human bypass, or a producer resubmit could land its stale reject on an
   * unrelated newer submission: double-bumping `judgmentRejects` and wiping
   * that newer submission's in-progress approval ledger. `reject()` has no
   * `run` parameter (unlike `green`) — it is step-scoped, not run-scoped, by
   * design (§4.1: authority follows the consume edge, keyed by actor name) —
   * so the fingerprint to CAS against is looked up via the task table's
   * *currently claimed* run for the judge step (`by`), the same lease record
   * `openRun` consults. This catches every case in §4.6 (producer resubmit, a
   * sibling judge's reject, a human bypass) because each moves the judged
   * stem off `submitted`. It does not (and structurally cannot, without a
   * `run` id on this verb) distinguish two *different* runs of the *same*
   * judge step racing on the *same* still-submitted version — e.g. a reaped
   * order's late reject arriving after its own task was re-claimed by a
   * fresh run. That narrower race predates this fix and is out of scope here.
   * See `docs/design.md` §24.9 for the full writeup and operator mitigations
   * (`parallel: 1`, a generous `reapTtl:` on slow judge steps).
   */
  reject(
    workflow: string,
    path: string,
    by: Author,
    text: string,
    requested?: string,
  ): { outcome: 'rejected' | 'born-rejected'; reason?: string } {
    const { def, modifier } = this.instanceFor(workflow);
    this.assertAuthority(def, by, path, 'reject');

    // F4: a reject on an artifact produced by a `calls:` step is a verdict on
    // the CHILD's work, not the parent's own — forward it. Detection: the
    // producing step declares `calls:`. The child is resolved via the
    // parent→child reverse index (store.findChildByParent); if no child was
    // ever spawned there is nothing to judge, so refuse (consistent with the
    // verb-guard rule below that a verdict needs a built version).
    const producingStep = def.steps.find((s) => s.produces.some((p) => p.stem === path));
    if (producingStep !== undefined && isCallStep(producingStep)) {
      const bind = producingStep.produces.find((p) => p.stem === path)?.bind;
      if (requested !== undefined) {
				if (bind?.to !== 'modifier') {
					throw new Error(`requested modifier is only valid when artifact '${path}' binds to modifier`);
				}
				this.assertBoundModifier(def, requested);
      }
      return this.rejectCallsArtifact(workflow, def, producingStep, path, by, text, requested);
    }

    const judgeStep = def.steps.find((s) => s.name === by);
    const judgedStem = judgeStep?.judges;
    let releasedRun: string | undefined;

    const result = this.store.tx((): { outcome: 'rejected' | 'born-rejected'; reason?: string } => {
      if (!this.invocationCurrent(workflow)) return { outcome: 'born-rejected', reason: 'historical invocation or canceled run' };
      const art = this.store.getArtifact(workflow, path);
      if (!art) throw new Error(`cannot reject unknown artifact: ${path}`);
      if (requested !== undefined) {
				const bind = this.artifactBind(def, art);
				if (bind?.to !== 'modifier') {
					throw new Error(`requested modifier is only valid when artifact '${path}' binds to modifier`);
				}
				this.assertBoundModifier(def, requested);
      }

      if (judgedStem !== undefined) {
	const task = this.store.getTask(workflow, by, '');
	if (!activeJudgesForStem(def, judgedStem, modifier).some((judge) => judge.name === judgeNameOf(judgeStep!))) {
	  if (task?.run) {
	    this.releaseLeaseOnBornReject(workflow, task.run);
	    releasedRun = task.run;
	  }
	  this.settle(workflow, def);
	  return {
	    outcome: 'born-rejected',
	    reason: `judge '${judgeNameOf(judgeStep!)}' is inactive for the current workflow modifier`,
	  };
	}
        // A judge's reject targets the judged stem, mirroring green()'s
        // judge-approve branch (§24.4): CAS-guard against a stale verdict
        // before applying it.
        const run = task?.run ? this.store.getRun(task.run) : undefined;
        const cas = this.judgeCasCheck(art, judgedStem, run?.fingerprint ?? {});
        if (cas.moved) {
          if (task?.run) {
            this.releaseLeaseOnBornReject(workflow, task.run);
            releasedRun = task.run;
          }
          this.settle(workflow, def);
          return { outcome: 'born-rejected', reason: cas.reason };
        }
      }

      // §6: a judgment verdict is about a *produced* version (design §6) — refuse
      // a reject on anything that isn't currently a build (`green`) or awaiting
      // verdict (`submitted`). Two concrete wedges this closes: rejecting a
      // never-built `owed` artifact would burn a judgmentRejects toward the §6
      // stall cap with zero build attempts (a silent freeze — the producer side
      // never re-offers past the cap); rejecting a terminal `retracted` collection
      // member would flip a dead member back to a live `rejected` debt, but no
      // firing shape can ever rebuild a bare collection element (§11.3: retracted
      // is terminal, out of the live set), so the instance wedges permanently.
      // The judge-CAS branch above already guarantees `submitted` for judge
      // verdicts that reach here (a stale one already returned born-rejected),
      // so this only bites the plain/human reject path in practice.
      if (art.acceptance !== 'green' && art.acceptance !== 'submitted') {
        throw new Error(
          `cannot reject '${path}' in state '${art.acceptance}': a verdict requires a built version (green|submitted)`,
        );
      }

      // §24 §3.1/§4.4: a judge reject (or a human reject on a `submitted`
      // artifact) is a quality verdict, not a cascade invalidation — it wins
      // immediately regardless of any other judge's already-recorded approval,
      // bumps `judgmentRejects` exactly once for this submission (this call IS
      // that one verdict — the artifact leaves `submitted` right after, so no
      // other judge's reject can double-count it), and clears the now-moot
      // sign-off ledger so a rebuilt/resubmitted artifact is judged fresh.
      this.store.putArtifact({
        ...art,
        acceptance: 'rejected',
        judgmentRejects: art.judgmentRejects + 1,
        approvals: undefined,
				reasons: [...art.reasons, reason('reject', 'judgment', by, text, art.version, requested)],
      });
      // The producer's claim survives this reject (settle() writes artifact rows
      // only), so its frozen target is now one behind the version the next
      // commit will land. `art` is the pre-write snapshot and a reject does not
      // bump `version`, so `art.version + 1` is the same expression buildOrder
      // stamps at issue.
      this.restampOwedTarget(workflow, art.producer, path, art.version + 1);
      this.settle(workflow, def);
      return { outcome: 'rejected' };
    });
    this.fire({
      type: 'commit',
      workflow,
      path,
      action: 'reject',
      ...(result.outcome === 'born-rejected' ? { outcome: 'born-rejected' as const } : {}),
    });
    if (result.outcome === 'born-rejected' && releasedRun !== undefined) {
      this.fire({ type: 'closed', workflow, run: releasedRun, outcome: 'released' });
    }
    this.fireSettled(workflow);
    return result;
  }

  /**
   * F4: forward a reject on a `calls:`-produced artifact to the CHILD's
   * outcome artifact, then reopen the parent calls artifact to `owed` pinned
   * (via `childOutcomePin`) to the just-rejected child outcome version, so
   * STEP 6's mirror only fires again once the child has actually rebuilt past
   * this verdict (§ F4 settled design).
   *
   * The forward is engine-internal: authority was already checked against the
   * PARENT def by `assertAuthority` in `reject()` above, so the child's own
   * `assertAuthority` is not consulted — the author recorded on the child's
   * reasons entry is `parent:<by>` to make the indirection visible in its
   * audit thread.
   */
  private rejectCallsArtifact(
    parentWf: string,
    def: WorkflowDef,
    producingStep: StepDef,
    callsStem: string,
    by: Author,
    text: string,
    requested?: string,
  ): { outcome: 'rejected' | 'born-rejected'; reason?: string } {
    const child = this.currentCallsChild(parentWf, callsStem);
    if (!child) {
      throw new Error(
        `cannot reject '${callsStem}': no child instance has been spawned yet (a verdict requires a built version)`,
      );
    }
    const childDef = this.defFor(child.id);
    const childOutcomeStem = childDef.outputs![0]!;

    const result = this.store.tx((): { outcome: 'rejected' | 'born-rejected'; reason?: string } => {
      // Child resolution happens before BEGIN IMMEDIATE. Another connection may
      // replace the current invocation or revoke admission in that window. Check
      // both the parent's ancestry/admission and the exact selected child while
      // holding the write lock, before touching either generation's artifacts.
      if (!this.invocationCurrent(parentWf) || this.currentCallsChild(parentWf, callsStem)?.id !== child.id) {
        return { outcome: 'born-rejected', reason: 'historical invocation or canceled run' };
      }
      const parentArt = this.store.getArtifact(parentWf, callsStem);
      if (!parentArt) throw new Error(`cannot reject unknown artifact: ${callsStem}`);
      if (parentArt.acceptance !== 'green' && parentArt.acceptance !== 'submitted') {
        throw new Error(
          `cannot reject '${callsStem}' in state '${parentArt.acceptance}': a verdict requires a built version (green|submitted)`,
        );
      }

      const childArt = this.store.getArtifact(child.id, childOutcomeStem);
      if (!childArt) throw new Error(`cannot reject '${callsStem}': child outcome artifact missing`);

      // Child outcome → rejected, judgmentRejects+1, author `parent:<by>`.
      this.store.putArtifact({
        ...childArt,
        acceptance: 'rejected',
        judgmentRejects: childArt.judgmentRejects + 1,
        approvals: undefined,
				reasons: [...childArt.reasons, reason('reject', 'judgment', `parent:${by}` as Author, text, childArt.version, requested)],
      });
      // Same stranding as the plain reject above, one instance down: the child's
      // producing step can hold an open claim in the CHILD workflow. The parent
      // `calls` artifact reopened below needs no re-stamp — a `calls:` step never
      // becomes a worker order (src/model.ts), so no claim owes it.
      this.restampOwedTarget(child.id, childArt.producer, childOutcomeStem, childArt.version + 1);
      this.settle(child.id, childDef);

      // Parent calls artifact → reopened to owed (not left rejected), pinned
      // to the just-rejected child outcome version.
      this.store.putArtifact({
        ...parentArt,
        acceptance: 'owed',
        fingerprint: { ...(parentArt.fingerprint ?? {}), [Engine.CHILD_OUTCOME_PIN_KEY]: childArt.version },
        reasons: [
          ...parentArt.reasons,
          {
            at: nowMs(),
            action: 'reopen' as const,
            kind: 'structural' as const,
            by: 'engine' as const,
            text: `reject forwarded to child outcome '${childOutcomeStem}': ${text}`,
            fromVersion: parentArt.version,
          },
        ],
      });
      this.settle(parentWf, def);
      return { outcome: 'rejected' };
    });
    this.fire({ type: 'commit', workflow: parentWf, path: callsStem, action: 'reject',
      ...(result.outcome === 'born-rejected' ? { outcome: 'born-rejected' as const } : {}) });
    // No settle or maintenance writes may follow a stale rejection.
    if (result.outcome === 'born-rejected') return result;
    this.fireSettled(parentWf);
    // The child's own firings (re-arming its producer with the feedback on
    // its owes thread) need tick(child) — not driven from here; see docs/design.md
    // M2/M2B "sweeping" note. Prompt maintainCalls now so the parent's own
    // state (owed/pin) is visible immediately, mirroring provideInput's cascade.
    this.maintainCalls(parentWf, def);
    return result;
  }

  /** Retract a collection member (§11.3): drop it, terminally; abandon the index. */
  retract(workflow: string, path: string, by: Author, text: string): void {
    const def = this.defFor(workflow);
    const el = parseElement(path);
    if (!el || el.suffix !== '') throw new Error(`retract is only valid on a collection member: ${path}`);
    // §4.1/§11.3: same authority rule as reject — only a consumer of the member's
    // stem (or human/engine) may drop it. Without this, any string actor name
    // (even one not in the def) could terminally retract a green member of a
    // sealed collection. assertAuthority resolves an element path to its stem
    // via parseElement internally, so `path` (not `el.stem`) is passed straight
    // through, same as reject().
    this.assertAuthority(def, by, path, 'retract');
    this.store.tx(() => {
      const art = this.store.getArtifact(workflow, path);
      if (!art) throw new Error(`cannot retract unknown artifact: ${path}`);
      this.store.putArtifact({
        ...art,
        acceptance: 'retracted',
        reasons: [...art.reasons, reason('retract', 'judgment', by, text, art.version)],
      });
      this.settle(workflow, def);
    });
    this.fire({ type: 'commit', workflow, path, action: 'retract' });
    this.fireSettled(workflow);
  }

  /** A producer skips its own owed output on a dead branch (§16.1 routing). */
  skip(workflow: string, path: string, by: Author, text: string): void {
    const def = this.defFor(workflow);
    this.store.tx(() => {
      const arts = this.artMap(workflow);
      const art = arts.get(path);
      if (!art) throw new Error(`cannot skip unknown artifact: ${path}`);
      if (by !== 'human' && by !== art.producer) {
        throw new Error(`only the producer (${art.producer}) may skip ${path}, not ${by}`);
      }
      // Fingerprint the inputs this skip rests on, so the level-trigger only
      // re-arms the branch when those inputs *move* (§16.1), not merely stay green.
      const req = requiredInputs(def, arts, art);
      const fp = computeFingerprint(arts, req);
      // F4: a calls: step declares `consumes: []`, so `req` above never sees
      // its real input — the child outcome, which lives in another instance.
      // Capture the same version pin `childOutcomePin` uses elsewhere, so a
      // skip made on evidence from child version N survives arbitrary ticks
      // (order A) until the child actually rebuilds past N (order B).
      const producingStep = def.steps.find((s) => s.name === art.producer);
      if (producingStep !== undefined && isCallStep(producingStep)) {
        const pin = this.childOutcomePin(workflow, path);
        if (pin !== undefined) fp[Engine.CHILD_OUTCOME_PIN_KEY] = pin;
      }
      this.store.putArtifact({
        ...art,
        acceptance: 'skipped',
        fingerprint: fp,
        reasons: [...art.reasons, reason('skip', 'structural', by, text, art.version)],
      });
      this.settle(workflow, def);
    });
    this.fire({ type: 'commit', workflow, path, action: 'skip' });
    this.fireSettled(workflow);
  }

  /**
   * ESCALATION: a producing step stops and asks a human, instead of guessing.
   *
   * WHY THIS IS A SEPARATE VERB AND NOT A FLAVOUR OF `reject`. `reject` is a
   * *verdict on a built version* — it refuses any artifact that is not `green`
   * or `submitted` (see the guard in `reject()`), because bumping
   * `judgmentRejects` on a never-built `owed` artifact would burn stall budget
   * with zero build attempts and silently freeze the producer. `ask` targets
   * exactly that state: the artifact the asking step still OWES and has decided
   * it cannot honestly build. Different precondition, different counter policy,
   * different author — so, a different method.
   *
   * WHAT IT CLOSES. Before this verb a step agent that could not proceed had two
   * options, and both were observed damaging real runs:
   *   1. Submit something it did not believe. The artifact greens and every
   *      downstream step builds on a fabrication.
   *   2. End its turn without submitting. The task re-arms, a fresh worker
   *      starts from the same missing information, and the step retries until
   *      it hits the stall cap — burning budget to relearn the same blocker.
   * Neither ever reaches a person. `ask` is the third option.
   *
   * MECHANICS. The artifact moves `owed` → `rejected` with a trailing reason of
   * kind `'question'`. `isHeld` (model.ts) recognises that kind, so `frozen()`
   * is true and the engine stops re-arming the producer — no retry storm. NO
   * counter moves: `judgmentRejects` and `schemaRejects` are untouched, because
   * a question is not a failed attempt and must not consume stall budget.
   *
   * THE ANSWER IS `retry`. There is deliberately no `answer` verb. A human runs
   * `owenloop retry <workflow> <path> --text "<answer>"`, which appends a
   * `'structural'` reason — clearing held-ness automatically, since `isHeld`
   * reads only the LAST entry — re-arms the artifact to `owed`, and leaves the
   * answer sitting on the reason thread that the next fresh worker reads in its
   * order. Two ways into held, one way out.
   *
   * AUTHORITY. Not `assertAuthority`: that follows the CONSUME edge (who may
   * invalidate someone else's work), and this is the opposite direction — the
   * producer speaking about its own debt. So the rule is that `by` must be the
   * artifact's own producer (or `human`/`engine`).
   */
  ask(workflow: string, path: string, by: Author, question: string): void {
    const def = this.defFor(workflow);
    this.store.tx(() => {
      const art = this.store.getArtifact(workflow, path);
      if (!art) throw new Error(`cannot ask about unknown artifact: ${path}`);
      if (by !== 'human' && by !== 'engine' && art.producer !== by) {
        throw new Error(
          `${by} has no authority to ask about ${path} (it is produced by '${art.producer}'). ` +
            `\`ask\` is the producer speaking about its own debt; to send someone else's work back, use \`reject\`.`,
        );
      }
      // A question is only meaningful about work not yet delivered. On a
      // `green`/`submitted` artifact the honest move is `reject` (there is a
      // version to have an opinion about); on `retracted`/`skipped` there is no
      // live debt left to answer.
      if (art.acceptance !== 'owed' && art.acceptance !== 'rejected') {
        throw new Error(
          `cannot ask about '${path}' in state '${art.acceptance}': ` +
            `\`ask\` records a blocker on work still owed (owed|rejected)`,
        );
      }
      this.store.putArtifact({
        ...art,
        acceptance: 'rejected',
        reasons: [...art.reasons, reason('ask', 'question', by, question, art.version)],
      });
      this.settle(workflow, def);
    });
    this.fire({ type: 'commit', workflow, path, action: 'ask' });
    this.fireSettled(workflow);
  }

  /**
   * Human stall-clearing lever (§6): reset an artifact's judgment-reject count
   * and re-arm it to `owed`, optionally appending a line of guiding context that
   * rides to the next producer on the order's `owes` thread. This is how a
   * stalled (capped-out) artifact gets unstuck and steered, rather than thrashing
   * forever or being abandoned. For a stuck collection member, `retract` instead.
   *
   * This is ALSO the answer path for `ask` above — `retry --text "<answer>"`
   * appends a `'structural'` reason, which clears held-ness and delivers the
   * answer to the next worker on the same thread. There is no separate
   * `answer` verb by design.
   */
  retry(workflow: string, path: string, by: Author = 'human', text = 'retry: stall cleared'): void {
    const def = this.defFor(workflow);
    // §4.1: same authority rule as reject/retract — only a consumer of the
    // stem (or human/engine) may re-arm it.
    this.assertAuthority(def, by, path, 'retry');
    this.store.tx(() => {
      const art = this.store.getArtifact(workflow, path);
      if (!art) throw new Error(`cannot retry unknown artifact: ${path}`);
      // §11.3: retry re-arms to `owed`, but a bare collection element that has
      // been retracted has no producer firing that can ever rebuild it — retry
      // would resurrect a terminally-dropped member into a guaranteed wedge.
      // `retract` is final by design; every other state (rejected, stalled,
      // skipped, green) stays a legal retry target.
      if (art.acceptance === 'retracted') {
        throw new Error(`cannot retry '${path}': it was retracted, which is terminal (use a fresh collection element instead)`);
      }
      this.store.putArtifact({
        ...art,
        acceptance: 'owed',
        judgmentRejects: 0,
        schemaRejects: 0,
        // §24 §4.11: a retry after a judge-reject stall clears the sign-off
        // ledger along with the counters, so the rebuilt artifact is judged
        // fresh rather than inheriting stale approvals from the stalled round.
        approvals: undefined,
        reasons: [...art.reasons, reason('retry', 'structural', by, text, art.version)],
      });
      this.settle(workflow, def);
    });
    this.fire({ type: 'commit', workflow, path, action: 'retry' });
    this.fireSettled(workflow);
  }

  // ---- run lifecycle ---------------------------------------------------------

  /** Close a run (audit/budget) and release its lease so the task can re-arm. */
  close(
    workflow: string,
    run: string,
    outcome: 'ok' | 'no_work' | 'released' | 'failed' | 'skipped' = 'ok',
    summary?: string,
    opts?: {
      /** Disable the child-to-parent cascade only while terminating an entire
       * calls tree. A live parent needs this cascade for forward progress. */
      maintainParent?: boolean;
    },
  ): void {
    this.store.tx(() => {
      const r = this.store.getRun(run);
      if (!r) throw new Error(`no such run: ${run}`);
      const patch: { outcome: 'ok' | 'no_work' | 'released' | 'failed' | 'skipped'; summary?: string } = { outcome };
      if (summary !== undefined) patch.summary = summary;
      this.store.updateRun(run, patch);
      const task = this.store.getTask(workflow, r.step, r.key ?? '');
      if (task && task.status === 'claimed' && task.run === run) {
        this.store.putTask({
          workflow,
          step: r.step,
          key: r.key ?? '',
          status: 'idle',
	  // A public close hands back a real claimed lease. Count the churn so
	  // pickup-window lapses and explicit holder releases are visible in
	  // instance status; released runs still remain outside run budgets.
	  attempts: outcome === 'released' ? task.attempts + 1 : task.attempts,
          ...(task.alarmAt !== undefined ? { alarmAt: task.alarmAt } : {}),
        });
      }
    });
    // Closing releases a lease; it touches no artifact state, so there is no
    // forward cascade and no `settled` to derive — just the lifecycle signal.
    this.fire({ type: 'closed', workflow, run, outcome });
    // M2B cascade-up prompt: closing a run may advance the child's artifact state.
    // Terminal tree cancellation closes every lease itself. Maintaining a
    // parent while that tree is being torn down can create new calls children.
    if (opts?.maintainParent !== false) this.triggerParentIfChild(workflow);
  }

  /**
   * Touch the liveness timestamp on an open run's task. A run that periodically
   * calls heartbeat() will never be falsely reaped as long as beats arrive within
   * the effective TTL — EXCEPT (A3) when a max-lease cap is CONFIGURED and total
   * lifetime since the original claim exceeds it: past `claimedAt + maxLease` the
   * read-side freshness predicate (`isClaimFresh`) reports the lease stale no
   * matter how recent the beat, so a wedged-but-beating run is reaped and
   * re-claimable. With no cap configured (the default) beats extend the lease
   * indefinitely. This write stays dumb — it only records `heartbeatAt`; the
   * clamp is judged on read. Throws (via openRun) if the run no longer holds its
   * lease.
   */
  heartbeat(workflow: string, run: string, now?: number): void {
    const ts = now ?? nowMs();
    this.store.tx(() => {
      // openRun enforces: exists, not closed, task.run === run
      const r = this.openRun(workflow, run);
      this.store.touchHeartbeat(workflow, r.step, r.key ?? '', ts);
    });
  }

  /** Release stranded leases (claimed by a dead/closed run, or past the TTL). */
  reap(workflow: string, now = nowMs(), def?: WorkflowDef): number {
    return this.reapDetailed(workflow, now, def).count;
  }

  /**
   * Same lease-cleanup loop `reap()` runs, but reports what it reaped and
   * accepts a `ttlOverride` so `reap --now` (admin stand-down) can force every
   * claim stale without perturbing the `now` clock (which would also skew any
   * future cadence/budget math sharing this helper).
   */
  private reapDetailed(
    workflow: string,
    now: number,
    def?: WorkflowDef,
    opts: { ttlOverride?: number } = {},
  ): { count: number; details: ReapDetail[] } {
    const resolvedDef = def ?? this.defFor(workflow);
    let n = 0;
    const details: ReapDetail[] = [];
    for (const task of this.store.listTasks(workflow)) {
      if (task.status !== 'claimed') continue;
      const run = task.run ? this.store.getRun(task.run) : undefined;
      const stepDef = resolvedDef.steps.find((l) => l.name === task.step);
      const realTtl = this.effectiveTtl(stepDef);
      const maxLease = this.effectiveMaxLease(stepDef);
      // Classify why (if at all) this claim is stranded, in the same precedence
      // order the disjunction has always evaluated: run-missing, then run-closed,
      // then a liveness failure. The stranding DECISION honors ttlOverride (so
      // `reap --now` forces even a fresh claim stale), but the reported REASON is
      // computed under the REAL ttl — a lease that was fresh under real rules and
      // only cleared by the override reports `forced`, not a misleading liveness
      // reason (§ CLI reap --now).
      let reason: ReapReason | undefined;
      if (!run) {
        reason = 'run-missing';
      } else if (run.outcome !== undefined) {
        reason = 'run-closed';
      } else if (task.claimedAt !== undefined) {
        const effTtl = opts.ttlOverride ?? realTtl;
        if (this.staleness(task, now, effTtl, maxLease) !== 'fresh') {
          const realReason = this.staleness(task, now, realTtl, maxLease);
          reason = realReason === 'fresh' ? 'forced' : realReason;
        }
      }
      if (reason !== undefined) {
        this.store.putTask({
          workflow,
          step: task.step,
          key: task.key,
          status: 'idle',
          attempts: task.attempts + 1,
          ...(task.alarmAt !== undefined ? { alarmAt: task.alarmAt } : {}),
        });
        n++;
        const detail: ReapDetail = { step: task.step, key: task.key, reason };
        if (task.run !== undefined) detail.run = task.run;
        details.push(detail);
      }
    }
    return { count: n, details };
  }

  /**
   * Deliberately run the reaper outside a full `tick` (no maintain/eligibility/
   * claim cycle — `calls:` child maintenance is intentionally untouched here,
   * keeping this scoped to lease cleanup only). `opts.ttlOverride: 0` is the
   * admin stand-down: it forces every claim stale regardless of its real TTL,
   * for clearing a dead worker's lease by hand. Runs inside a transaction like
   * every other mutating engine method, since it writes task rows.
   */
  reapWithDetails(
    workflow: string,
    now = nowMs(),
    def?: WorkflowDef,
    opts: { ttlOverride?: number } = {},
  ): { count: number; details: ReapDetail[] } {
    return this.store.tx(() => this.reapDetailed(workflow, now, def, opts));
  }

  // ---- observability ---------------------------------------------------------

  status(workflow: string): EngineWorkflowStatus {
    const wf = this.store.getWorkflow(workflow);
    if (!wf) throw new Error(`no such workflow instance: ${workflow}`);
    const { def, modifier } = this.instanceFor(workflow);
    const arts = this.artMap(workflow);
    const st: EngineWorkflowStatus = workflowStatus(def, arts, { modifier });
    const invocationSteps = def.steps.filter(s => s.callsInterface?.selection === 'invocation');
    if (invocationSteps.length) st.invocations = Object.fromEntries(invocationSteps.map(s => [s.produces[0]!.stem, this.invocationStatus(workflow, s.produces[0]!.stem)]));
    // Enrich each debt with its producer's crash-step signal (the run log; the
    // pure layer has no store). A map-step producer fires once per element, its
    // run keyed by the consumed element path (e.g. "gather.source[0]"); a
    // plain/reduce producer fires with key "". Recover that firing key from the
    // debt's path so the streak is counted per element, not collapsed to "".
    for (const d of st.debts) {
      const a = arts.get(d.path);
      if (!a) continue;
      const el = parseElement(a.path);
      const key = el ? elementPath(el.stem, el.index) : '';
      const fr = this.store.recentFailedRuns(workflow, a.producer, key);
      if (fr > 0) d.failedRuns = fr;
      // NEW: surface per-step attempts (lease-churn count)
      const task = this.store.getTask(workflow, a.producer, key);
      if (task && task.attempts > 0) d.attempts = task.attempts;
    }
    // §23.6.8: surface a `calls:` child on each unpaid calls debt so a stalled
    // descendant is visible from the root. Walk the debts again: a debt whose
    // path is a calls: step's produced stem, with a spawned child, gets a
    // recursive child summary (all instance-crossing logic stays here, in the
    // engine — the pure workflowStatus never touches another instance).
    for (const d of st.debts) {
      const callsStep = def.steps.find((s) => isCallStep(s) && s.produces[0]!.stem === d.path);
      if (!callsStep) continue;
      const child = this.currentCallsChild(workflow, d.path);
      if (!child) continue;
      const summary = this.childStatusSummary(child.id, new Set());
      if (summary !== undefined) d.child = summary;
    }
    // §28: informational drift flag — compare the currently-loaded live def
    // for this instance's def NAME against the pinned snapshot's hash. Only
    // meaningful when a pin exists; only computable when the live def still
    // resolves (it may have been deleted/renamed since the instance was
    // pinned — that must not make `status` throw for a pinned instance that
    // no longer needs the live def to keep running).
    if (wf.defSnapshot !== undefined) {
      let live: WorkflowDef | undefined;
      try {
        live = this.resolveDef(wf.def);
      } catch {
        live = undefined;
      }
      if (live !== undefined) {
        const pinnedHash = wf.defHash ?? hashDef(wf.defSnapshot);
        st.defDrift = hashDef(live) !== pinnedHash;
      }
    }
    // NEW: surface in-flight (claimed) tasks — same enrichment pattern as the
    // debts loop above, since this needs the task table and the pure
    // workflowStatus() has no store access.
    const now = nowMs();
    for (const task of this.store.listTasks(workflow)) {
      if (task.status !== 'claimed') continue;
      const entry: WorkflowStatus['inFlight'][number] = { step: task.step, key: task.key, attempts: task.attempts };
      if (task.run !== undefined) entry.run = task.run;
      if (task.claimedAt !== undefined) entry.claimedAt = task.claimedAt;
      if (task.heartbeatAt !== undefined) entry.heartbeatAt = task.heartbeatAt;
      if (task.claimedAt !== undefined) entry.claimAgeMs = now - task.claimedAt;
      if (task.heartbeatAt !== undefined) entry.heartbeatAgeMs = now - task.heartbeatAt;
      st.inFlight.push(entry);
    }
    return st;
  }

  // ---- alarm API (E-SETALARM / E-DUE) ----------------------------------------

  /** Set a persistent alarm for an idle evaluator step. Survives restart. */
  setAlarm(workflow: string, step: string, at: number): void {
    this.store.setAlarm(workflow, step, at);
  }

  /** Clear the alarm for an idle evaluator step. */
  clearAlarm(workflow: string, step: string): void {
    this.store.clearAlarm(workflow, step);
  }

  /**
   * Returns the earliest pending time-trigger among idle evaluators for this workflow,
   * and whether it is due at `now`. Used by an external scheduler to decide when to
   * wake this instance.
   */
  nextAlarm(workflow: string, opts: { now?: number } = {}): { dueAt: number | null; isDue: boolean } {
    const now = opts.now ?? nowMs();
    const def = this.defFor(workflow);
    const lastProgressMs = this.store.lastProgressMs(workflow);
    let earliest: number | null = null;

    for (const step of def.steps) {
      if (!step.on?.includes('idle')) continue;
      const alarmAt = this.store.getAlarm(workflow, step.name);
      const threshold = alarmAt ?? (lastProgressMs + (step.idleAfterMs ?? 0));
      if (earliest === null || threshold < earliest) earliest = threshold;
    }

    return {
      dueAt: earliest,
      isDue: earliest !== null && now >= earliest,
    };
  }

  // ---- internals -------------------------------------------------------------

  /**
   * Deliver `event` to every subscriber synchronously, in registration order.
   * The set is snapshotted so a listener that (un)subscribes mid-dispatch does
   * not mutate the step. A throwing listener is isolated — its error is routed
   * to `onListenerError` (default: swallowed) and never rethrown — so one bad
   * subscriber can neither roll back the already-committed write nor starve its
   * siblings. A no-subscriber engine short-circuits to zero cost.
   */
  private fire(event: EngineEvent): void {
    if (this.listeners.size === 0) return;
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (err) {
        this.onListenerError?.(err, event);
      }
    }
  }

  /**
   * Emit the post-commit `settled` event — `done` plus the eligible step names,
   * the no-poll signal a host watches to decide whether to re-`tick`. Guarded on
   * having a listener: deriving it runs a full `workflowStatus` artifact scan, so
   * a subscriber-free engine (the CLI and every non-observing caller) must pay
   * nothing — the hook stays strictly additive. Called only after a verb's tx has
   * committed (and thus already settled), so the read reflects the fixpoint.
   */
  private fireSettled(workflow: string): void {
    if (this.listeners.size === 0) return;
    const { def, modifier } = this.instanceFor(workflow);
    const arts = this.artMap(workflow);
    const st = workflowStatus(def, arts, { modifier });
    this.fire({ type: 'settled', workflow, done: st.done, eligible: st.eligible.map((e) => e.step) });
  }

  /** Compute the TimeFacts bag for idle eligibility from the current store state. */
  private computeTimeFacts(
    def: WorkflowDef,
    workflow: string,
    arts: ArtifactMap,
    now: number,
  ): TimeFacts {
    const lastProgressMs = this.store.lastProgressMs(workflow);
    const inFlight = this.isInFlight(workflow, now, def);
    const alarms = new Map<string, number>();
    for (const step of def.steps) {
      if (!step.on?.includes('idle')) continue;
      const alarmAt = this.store.getAlarm(workflow, step.name);
      if (alarmAt !== undefined) alarms.set(step.name, alarmAt);
    }
    void arts; // arts not needed here but passed for consistency
    return { now, lastProgressMs, inFlight, alarms };
  }

  /** Returns true if any fresh claimed task exists for this workflow. */
  private isInFlight(workflow: string, now: number, def: WorkflowDef): boolean {
    for (const task of this.store.listTasks(workflow)) {
      if (task.status !== 'claimed') continue;
      const run = task.run ? this.store.getRun(task.run) : undefined;
      const stepDef = def.steps.find((l) => l.name === task.step);
      const ttl = this.effectiveTtl(stepDef);
      const maxLease = this.effectiveMaxLease(stepDef);
      const fresh =
        !!run &&
        run.outcome === undefined &&
        (task.claimedAt === undefined || this.isClaimFresh(task, now, ttl, maxLease));
      if (fresh) return true;
    }
    return false;
  }

  /** Compute the earliest pending idle time-trigger (ms epoch), or null. */
  private computeDueAt(def: WorkflowDef, workflow: string, now: number): number | null {
    const lastProgressMs = this.store.lastProgressMs(workflow);
    let earliest: number | null = null;
    for (const step of def.steps) {
      if (!step.on?.includes('idle')) continue;
      const alarmAt = this.store.getAlarm(workflow, step.name);
      const threshold = alarmAt ?? (lastProgressMs + (step.idleAfterMs ?? 0));
      if (earliest === null || threshold < earliest) earliest = threshold;
    }
    void now; // for future use (filtering due vs pending)
    return earliest;
  }

  /** Materialize owed outputs + run the cascade to a fixpoint (inside a tx). */
  private settle(workflow: string, def: WorkflowDef, now?: number): void {
    for (const step of def.steps) {
      if (step.callsInterface?.selection !== 'invocation') continue;
      const art = this.store.getArtifact(workflow, step.produces[0]!.stem);
      if (!isGreen(art) || !art) continue;
      const binding = this.currentInvocation(workflow, step);
      if (!binding || !art.fingerprint?.[`__invocation_${binding.id}__`]) {
        this.store.putArtifact({ ...art, acceptance: 'owed', fingerprint: undefined },
          { action: 'reopened', actor: 'engine', reason: 'invocation generation moved' });
      }
    }
    const limit = 1000;
    for (let i = 0; i < limit; i++) {
      let arts = this.artMap(workflow);
      const owed = pendingOwed(def, arts);
      for (const a of owed) this.store.putArtifact({ ...a, workflow }, {
	action: 'owed', actor: 'engine', reason: 'artifact became owed',
      });
      if (owed.length) arts = this.artMap(workflow);

      // Only pass TimeFacts when we have a clock reading (tick path).
      // Non-tick settles (green, reject, etc.) never trigger idle re-arm.
      let timeFacts: TimeFacts | undefined;
      if (now !== undefined) {
        timeFacts = this.computeTimeFacts(def, workflow, arts, now);
      }

      const ops = maintainDecisions(def, arts, timeFacts);
      for (const op of ops) this.applyOp(workflow, def, arts, op);

      if (owed.length === 0 && ops.length === 0) return;
    }
    throw new Error(`settle did not converge for ${workflow} (possible cascade cycle)`);
  }

  private applyOp(workflow: string, def: WorkflowDef, arts: ArtifactMap, op: CascadeOp): void {
    if (op.kind === 'arm') {
      const handlerStep = def.steps.find((l) => l.name === op.handlerStep);
      if (!handlerStep) return;
      // Singleton outputs
      for (const p of handlerStep.produces.filter((pp) => pp.kind === 'singleton')) {
        const existing = arts.get(p.stem);
        if (!existing) {
          this.store.putArtifact({
            workflow,
            path: p.stem,
            producer: handlerStep.name,
            acceptance: 'owed',
            version: 0,
            reasons: [reason('reopen', 'structural', 'engine', op.reason, 0)],
            judgmentRejects: 0,
            schemaRejects: 0,
          });
        } else if (existing.acceptance === 'green') {
          // Re-arm: H fired before; re-invalidation re-arms it.
          this.store.putArtifact({
            ...existing,
            acceptance: 'owed',
            reasons: [...existing.reasons, reason('reopen', 'structural', 'engine', op.reason, existing.version)],
          });
        }
        // owed/rejected: already a debt, no change.
      }
      // Collection seals
      for (const p of handlerStep.produces.filter((pp) => pp.kind === 'collection')) {
        const sealKey = p.stem + '.sealed';
        const existing = arts.get(sealKey);
        if (!existing) {
          this.store.putArtifact({
            workflow,
            path: sealKey,
            producer: handlerStep.name,
            acceptance: 'owed',
            version: 0,
            reasons: [reason('reopen', 'structural', 'engine', op.reason, 0)],
            judgmentRejects: 0,
            schemaRejects: 0,
            sealOf: p.stem,
          });
        } else if (existing.acceptance === 'green') {
          this.store.putArtifact({
            ...existing,
            acceptance: 'owed',
            reasons: [...existing.reasons, reason('reopen', 'structural', 'engine', op.reason, existing.version)],
          });
        }
      }
      return;
    }
    const art = arts.get(op.path);
    if (!art) return;
    if (op.kind === 'rearm') {
      this.store.putArtifact({
        ...art,
        acceptance: 'owed',
        reasons: [...art.reasons, reason('reopen', 'structural', 'engine', op.reason, art.version)],
      });
      return;
    }
    if (op.kind === 'skip') {
      // A cascade-skip down a dead subtree carries a fingerprint too, so it
      // re-arms when the upstream branch revives (mirrors a producer skip).
      // §26: an auto-skip of a losing group sibling tags rejectKind 'exclusive'
      // instead of the default 'structural' (op.rejectKind carries this).
      // §26.2: if the skipped sibling was `submitted` (awaiting judgment), it
      // may be carrying a partial approvals sign-off — clear it the same way
      // a cascade reject does (§24 §4.3), so a stale sign-off never leaks onto
      // a later resubmission if the winner is un-greened and the branch revives.
      const clearApprovals = art.acceptance === 'submitted' && art.approvals !== undefined;
      this.store.putArtifact({
        ...art,
        acceptance: 'skipped',
        ...(clearApprovals ? { approvals: undefined } : {}),
        fingerprint: computeFingerprint(arts, requiredInputs(def, arts, art)),
        reasons: [...art.reasons, reason('skip', op.rejectKind ?? 'structural', 'engine', op.reason, art.version)],
      });
      return;
    }
    if (op.kind === 'pin') {
      // Pin: artifact stays green; fingerprint re-pointed to current input versions.
      // Does NOT change acceptance, does NOT bump version, does NOT reset stall counters.
      const req = requiredInputs(def, arts, art);
      this.store.putArtifact({
        ...art,
        fingerprint: computeFingerprint(arts, req),
        reasons: [...art.reasons, reason('pinned', 'structural', 'engine', op.reason, art.version)],
      });
      return;
    }
    const acceptance = op.kind === 'reject' ? 'rejected' : 'retracted';
    const action: ReasonAction = op.kind === 'reject' ? 'reject' : 'retract';
    // For held rejects (effect.onInvalidate=escalate), use 'invalidated-irreversible' kind
    // so isHeld() can detect them and suppress auto-re-eligibility.
    const rejectKind = op.kind === 'reject' && op.held ? 'invalidated-irreversible' : 'structural';
    // §24 §4.3: a cascade reject discards any pending/completed judge verdict on
    // the now-stale value — clear the sign-off ledger (the version-keyed check in
    // eligibleFirings would ignore stale entries anyway; clearing keeps state honest).
    const clearApprovals = art.acceptance === 'submitted' && art.approvals !== undefined;
    this.store.putArtifact({
      ...art,
      acceptance,
      ...(clearApprovals ? { approvals: undefined } : {}),
      reasons: [...art.reasons, reason(action, rejectKind, 'engine', op.reason, art.version)],
    });
  }

  /**
   * Re-stamp the owed version target for `path` on any OPEN claim that owes it.
   *
   * The target frozen at claim issue is `committed + 1`. That stays correct for
   * every refusal that leaves the run open WITHOUT bumping the artifact (the
   * schema reject and the artifact-bind reject in `green()`). It goes stale for
   * a judgment/human reject, which is preceded by a commit that already bumped
   * the artifact and which leaves the SAME claim live to retry: the next commit
   * lands `committed + 1` from the new committed version, while the producer is
   * still signing the old number into its proof's `produced[].version`. The
   * proof row is then stored under a key the envelope does not name, and the
   * consumer's version check refuses the artifact.
   *
   * Matching is by owed path, not by task key, so it is correct for map
   * elements without re-deriving the binding key. Runs inside the caller's open
   * tx (plain store writes, no nested tx).
   */
  private restampOwedTarget(workflow: string, producer: string, path: string, target: number): void {
    for (const task of this.store.listTasks(workflow)) {
      if (task.step !== producer || task.status !== 'claimed' || task.run === undefined) continue;
      // A closed run's next claim rebuilds the order from scratch and already
      // gets a fresh target, so only an open one can strand.
      const run = this.store.getRun(task.run);
      if (!run || run.outcome !== undefined) continue;
      this.store.restampOrderTarget(task.run, path, target);
    }
  }

  /**
   * §12.2 born-reject lease release: close the run (`released`) and re-arm its
   * task to `idle` so the firing is immediately re-claimable next tick. Runs
   * inside the caller's open tx (plain store write, no nested tx). Unlike reap()
   * it does NOT bump attempts — a CAS-stale born-reject is not lease churn. For
   * the same reason the outcome is `released` and not `no_work`: the step never
   * ran, so the run must not spend the daily budget or restart the cadence
   * clock either. `no_work` is reserved for a step that DID run and had nothing
   * to produce, which is a firing and does spend both. The
   * `closed` event is fired by the caller AFTER the tx commits (post-commit
   * ordering), matching public close().
   */
  private releaseLeaseOnBornReject(workflow: string, run: string): void {
    this.store.updateRun(run, { outcome: 'released' });
    const r = this.store.getRun(run);
    if (!r) return;
    const task = this.store.getTask(workflow, r.step, r.key ?? '');
    if (task && task.status === 'claimed' && task.run === run) {
      this.store.putTask({
        workflow,
        step: r.step,
        key: r.key ?? '',
        status: 'idle',
        attempts: task.attempts,
        ...(task.alarmAt !== undefined ? { alarmAt: task.alarmAt } : {}),
      });
    }
  }

  private bornReject(art: ArtifactData, movedPath: string, reasonText?: string): void {
    this.store.putArtifact({
      ...art,
      acceptance: 'rejected',
      reasons: [
        ...art.reasons,
        reason('born-rejected', 'structural', 'engine', `born-rejected: ${reasonText ?? `${movedPath} moved during this run`}`, art.version),
      ],
    });
  }

  /** Returns the path of a moved/non-green input, or {moved: undefined} if the CAS holds. */
  private casCheck(
    arts: ArtifactMap,
    req: string[],
    fp: Record<string, number>,
  ): { moved?: string; reason?: string } {
    for (const p of req) {
      if (!isGreen(arts.get(p))) return { moved: p, reason: `${p} is not green at commit` };
    }
    if (!fingerprintMatches(arts, req, fp)) {
      const moved = req.find((p) => (arts.get(p)?.version ?? -1) !== fp[p]) ?? req[0] ?? 'inputs';
      // Two structurally different causes share this branch: (a) ABSENT — the path
      // was never in the claim fingerprint at all (e.g. an allGreen/idle firing whose
      // inputs: [] yields fp={}, but the step still declares consumes:), so there is
      // no claimed version to have "moved" from; (b) CHANGED — the path WAS
      // fingerprinted but a concurrent commit moved it since claim. Keep the wording
      // distinct so the diagnostic doesn't lie about case (a).
      if (fp[moved] === undefined) {
        return { moved, reason: `${moved} was not in the claim fingerprint (this firing carried no input version for it)` };
      }
      return { moved, reason: `${moved} moved version during this run (claimed v${fp[moved]}, now v${arts.get(moved)?.version ?? -1})` };
    }
    return {};
  }

  /**
   * §24/§4.6: the judge-commit variant of `casCheck`. A judge doesn't gate on
   * its *inputs* being green (it consumes the judged stem while that stem is
   * `submitted`, not green) — it gates on the judged stem still being
   * `submitted` **at the version the judge's run fingerprinted at claim time**.
   * If the producer resubmitted (new version) or a human/other judge already
   * settled it (moved off `submitted`) while this judge's order was in flight,
   * the stale verdict is refused — the judge simply re-fires on the fresh state.
   */
  private judgeCasCheck(
    judged: ArtifactData | undefined,
    judgedStem: string,
    fp: Record<string, number>,
  ): { moved?: string; reason?: string } {
    if (!judged || judged.acceptance !== 'submitted') {
      return { moved: judgedStem, reason: `${judgedStem} is not submitted at commit` };
    }
    const fpVersion = fp[judgedStem];
    if (fpVersion !== undefined && judged.version !== fpVersion) {
      return { moved: judgedStem, reason: `${judgedStem} moved version during this run` };
    }
    return {};
  }

  /**
   * §26: refuse a commit that would violate its produce-group's exclusivity
   * contract. Only `exactlyOne`/`atMostOne` groups gate at commit time (an
   * `atLeastOne` group never refuses — any number of members may be green).
   * Looks up the group by scanning the artifact's producer step's `groups:`
   * for one whose `of:` contains this stem; refuses iff a *different* sibling
   * in that group is already `green`. A sibling that is merely owed/rejected
   * is not a conflict — this artifact would simply become the group's winner.
   */
  private groupCasCheck(
    def: WorkflowDef,
    arts: ArtifactMap,
    art: ArtifactData,
  ): { rejected: boolean; reason?: string } {
    const winner = groupBlockingWinner(def, arts, art.path);
    if (winner === undefined) return { rejected: false };
    const producer = def.steps.find((l) => l.name === art.producer);
    const group = producer?.groups?.find((g) => g.of.includes(art.path))!; // safe: winner defined implies group found
    return {
      rejected: true,
      reason: `group '${group.group}' (${group.mode}) already has a winner: '${winner}' is green`,
    };
  }

  private artMap(workflow: string): Map<string, ArtifactData> {
    const m = new Map<string, ArtifactData>();
    for (const a of this.store.listArtifacts(workflow)) m.set(a.path, a);
    return m;
  }

  /**
   * §23.6.8: a compact summary of a `calls:` child for parent-status enrichment.
   * Uses the pure `workflowStatus` for the child's own debts (lighter than a
   * full recursive `Engine.status` — the `stalled` flag is already set by the
   * pure layer). `stalled` propagates recursively along the child's OWN unpaid
   * `calls:` path so a grandchild stall shows as `stalled: true` here. `debts`
   * is a COUNT — the `workflow` id is the human's inspection handle. `visited`
   * guards against any accidental instance cycle.
   *
   * Returns `undefined` when the child's def is unresolvable (an unpinned row
   * whose def was deleted/renamed) — practically unreachable since `calls:`
   * spawns pin (§28), but a summary is enrichment, and enrichment must not
   * make `status(parent)` throw (same stance as the §28 drift flag).
   */
  private childStatusSummary(childWf: string, visited: Set<string>): ChildStatusSummary | undefined {
    visited.add(childWf);
    let childDef: WorkflowDef;
    let childModifier: string | undefined;
    try {
      const instance = this.instanceFor(childWf);
      childDef = instance.def;
      childModifier = instance.modifier;
    } catch {
      return undefined;
    }
    const childArts = this.artMap(childWf);
    const cs = workflowStatus(childDef, childArts, { modifier: childModifier });
    let stalled = cs.debts.some((d) => d.stalled);
    if (!stalled) {
      for (const d of cs.debts) {
        const callsStep = childDef.steps.find((s) => isCallStep(s) && s.produces[0]!.stem === d.path);
        if (!callsStep) continue;
        const grandchild = this.currentCallsChild(childWf, d.path);
        if (!grandchild || visited.has(grandchild.id)) continue;
        if (this.childStatusSummary(grandchild.id, visited)?.stalled) {
          stalled = true;
          break;
        }
      }
    }
    return { workflow: childWf, def: childDef.name, done: cs.done, stalled, debts: cs.debts.length };
  }

  /**
   * The two per-instance facts a tick needs, from ONE run-record read: the def
   * this instance is pinned to, and the routing modifier it carries.
   *
   * Offer-time composition needs the modifier inside the claim path, where the
   * run record was not previously in scope. Reading it here — in the same
   * `getWorkflow` the def resolution already performs, once per tick frame —
   * keeps that cost at zero extra reads rather than one per claim.
   */
  private instanceFor(workflow: string): { def: WorkflowDef; modifier?: string } {
    const wf = this.store.getWorkflow(workflow);
    if (!wf) throw new Error(`no such workflow instance: ${workflow}`);
    // §28: prefer the pinned snapshot taken at create time (or last `adopt`).
    // Rows created before this feature shipped have no snapshot — fall back
    // to today's name-resolution, unchanged. This is the compatibility path,
    // not an error: an un-pinned instance behaves exactly as it always has.
    const def = wf.defSnapshot !== undefined ? wf.defSnapshot : this.resolveDef(wf.def);
    return wf.modifier !== undefined ? { def, modifier: wf.modifier } : { def };
  }

  private defFor(workflow: string): WorkflowDef {
    return this.instanceFor(workflow).def;
  }

  /**
   * §7: the modifier ONE offer of ONE firing composes with — the run's, or the
   * step's escalation target when the escalation rule has tripped.
   *
   * Derived, never stored. Every offer re-evaluates it from the artifact
   * counters, which is what makes the transition atomic (there is no separate
   * write that could half-apply), idempotent (recomputing it changes nothing),
   * and self-reversing (a human `retry` zeroes `judgmentRejects`, and the very
   * next offer composes with the run's modifier again).
   *
   * The trigger is per OUTPUT PATH: the firing escalates when any path it owes
   * has taken `escalation.after` judgment rejections. For a plain step that is
   * its single produce; for a map step each element firing escalates on its own
   * element's count, so one bad element does not promote the whole step.
   *
   * Three cases return the run's modifier untouched:
   *   - the step authors no `escalation:` block — rejections run the normal
   *     retry path at the same compound until the stall brake;
   *   - no owed path has reached the threshold yet;
   *   - the run's modifier ALREADY equals the escalation target — there is
   *     nothing to promote, so no `escalated` flag and no history record. A
   *     `deep` run whose builder escalates to `deep` is a no-op, not an event.
   *
   * `escalation` on the result is set ONLY in the case that actually changed
   * the routing; `claim` writes the history record from it.
   */
  private routingFor(
    step: StepDef,
    f: Firing,
    arts: ArtifactMap,
    runModifier: string | undefined,
  ): { modifier?: string; escalation?: EscalationRecord } {
    const rule = step.escalation;
    if (rule === undefined || rule.modifier === runModifier) {
      return runModifier !== undefined ? { modifier: runModifier } : {};
    }
    // `f.outputs` order is the def's produce order, so the reported path is
    // deterministic when more than one output has crossed the threshold.
    const path = f.outputs.find((p) => isEscalated(arts.get(p), rule.after));
    if (path === undefined) return runModifier !== undefined ? { modifier: runModifier } : {};
    const art = arts.get(path);
    const escalation: EscalationRecord = {
      path,
      to: rule.modifier,
      after: rule.after,
      judgmentRejects: art?.judgmentRejects ?? 0,
      episode: rejectionEpisode(art),
      atVersion: art?.version ?? 0,
    };
    if (runModifier !== undefined) escalation.from = runModifier;
    return { modifier: rule.modifier, escalation };
  }

  /**
   * Write the ONE artifact-history record for an escalation promotion.
   *
   * `version: 0` on purpose. The promotion belongs to the artifact across a
   * whole rejection episode, not to any single produced version — the episode
   * spans every attempt from the crossing rejection to the human `retry` that
   * ends it, and those attempts each produce their own version. Anchoring the
   * record to a version would either mislabel it or (since the row id mixes in
   * the version) write one row per version, breaking the once-per-episode
   * guarantee. `getArtifactHistory` collects version-0 events in its
   * artifact-level `events` bucket, which is exactly where this belongs; the
   * version the promotion took effect at is in `metadata.atVersion`.
   *
   * The dedupe key is `(step, firing key, episode)`. Step and key are in it
   * because two different steps can owe the same path in different firings; the
   * episode ordinal is what makes a SECOND promotion, after a human `retry` and
   * three fresh rejections, a distinct row rather than a swallowed duplicate.
   */
  private recordEscalation(workflow: string, f: Firing, e: EscalationRecord, now: number): void {
    this.store.recordArtifactEvent({
      workflow,
      path: e.path,
      version: 0,
      action: ESCALATION_ACTION,
      actor: 'engine',
      dedupe: `${ESCALATION_ACTION}:${f.step}:${f.key}:${e.episode}`,
      timestamp: now,
      reason: `step '${f.step}' escalated to modifier '${e.to}' after ${e.judgmentRejects} judgment rejection(s)`
        + ` (threshold ${e.after})`,
      metadata: {
        step: f.step,
        key: f.key,
        to: e.to,
        after: e.after,
        judgmentRejects: e.judgmentRejects,
        episode: e.episode,
        atVersion: e.atVersion,
        ...(e.from !== undefined ? { from: e.from } : {}),
      },
    });
  }

  private step(def: WorkflowDef, name: string): StepDef {
    const l = def.steps.find((x) => x.name === name);
    if (!l) throw new Error(`no such step in ${def.name}: ${name}`);
    return l;
  }

  /**
   * The JSON Schema (if any) declared for the artifact `art` greened by `green()`
   * — a map child binds to its step's per-element produce, everything else to a
   * singleton produce. Seals/collection elements go through `seal`/`emit` and are
   * not handled here. Returns undefined when no schema is declared (the default).
   */
  private produceSchema(def: WorkflowDef, art: ArtifactData): JsonSchema | undefined {
    const step = def.steps.find((l) => l.name === art.producer);
    if (!step) return undefined;
    const el = parseElement(art.path);
    if (el && el.suffix !== '') {
      const mp = step.produces.find(
        (p) => p.kind === 'map' && p.stem === el.stem && p.suffix === el.suffix,
      );
      return mp?.schema;
    }
    const sp = step.produces.find((p) => p.kind === 'singleton' && p.stem === art.path);
    return sp?.schema;
  }

  /**
   * Open a run for commit: it must exist, be unclosed, and still hold its lease.
   * The lease check rejects a zombie commit — a run that was reaped (its task
   * re-armed and possibly re-claimed by a newer run) must not green anything.
   */
  private openRun(workflow: string, run: string): ReturnType<Store['getRun']> & object {
    const r = this.store.getRun(run);
    if (!r) throw new Error(`no such run: ${run}`);
    if (r.outcome !== undefined) throw new Error(`run already closed: ${run}`);
    const task = this.store.getTask(workflow, r.step, r.key ?? '');
    if (!task || task.run !== run) {
      throw new Error(`run ${run} no longer holds its lease (reaped or superseded)`);
    }
    return r;
  }

  /** Resolve a collection on the held run. Pre-v7 orderless runs retain their
   * unambiguous single-collection behavior; persisted orders require exact debt. */
  private collectionStemForRun(
    step: StepDef,
    run: ReturnType<Store['getRun']> & object,
    requested?: string,
  ): string {
    const collections = collectionProduces(step);
    if (collections.length === 0) throw new Error(`step ${step.name} does not produce a collection`);
    if (requested === undefined && collections.length !== 1) {
      throw new Error(`step ${step.name} produces multiple collections; specify a stem`);
    }
    const stem = requested ?? collections[0]!.stem;
    if (!collections.some((produce) => produce.stem === stem)
      || (run.order === undefined && collections.length !== 1)
      || (run.order !== undefined && !run.order.owes.some((owed) => owed.path === sealPath(stem)))) {
      throw new Error(`run ${run.id} does not owe collection seal ${sealPath(stem)}`);
    }
    return stem;
  }

  /**
   * Authority (§4.1): only a step that consumes `path`'s stem (or a human/engine)
   * may judgment-reject it. Consuming is dual-purpose — it is also how a step is
   * granted the right to invalidate an artifact (so a step that must send an
   * artifact back, even one it only judges, must declare it in `consumes`).
   */
  private assertAuthority(def: WorkflowDef, by: Author, path: string, _action: string): void {
    if (by === 'human' || by === 'engine') return;
    const el = parseElement(path);
    const stem = el ? el.stem : path.replace(/\.sealed$/, '');
    const step = def.steps.find((l) => l.name === by);
    if (!step) throw new Error(`unknown actor: ${by}`);

    if (step.judges !== undefined) {
      // §24: a judge may only invalidate the exact stem named in its own
      // `judges:` marker — never a stem it merely consumes for context via
      // `inputs: true` (defs.ts synthesizeJudgeSteps splices the producer's
      // own input stems into a judge's `consumes` for read-only context;
      // that consume edge must grant NO reject authority over those stems).
      if (step.judges !== stem && step.judges !== path) {
        throw new Error(
          `${by} has no authority to invalidate ${path} (it judges \`${step.judges}\`, not \`${stem}\`). ` +
            `A judge may only reject the stem named in its own \`judges:\` marker.`,
        );
      }
      return;
    }

    const consumesIt = step.consumes.some((c) => c.stem === stem || c.stem === path);
    if (!consumesIt) {
      throw new Error(
        `${by} has no authority to invalidate ${path} (it does not consume it). ` +
          `Authority follows the consume edge (§4.1): add \`${stem}\` to ${by}'s \`consumes\` to grant it.`,
      );
    }
  }
}

// ---- helpers -----------------------------------------------------------------

function reason(
  action: ReasonAction,
  kind: RejectKind,
  by: Author,
  text: string,
  fromVersion: number,
  requested?: string,
): ReasonEntry {
  return { at: nowMs(), action, kind, by, text, fromVersion, ...(requested !== undefined ? { requested } : {}) };
}

function nextIndex(arts: ArtifactMap, stem: string): number {
  let max = -1;
  for (const a of arts.values()) {
    const el = parseElement(a.path);
    if (el && el.stem === stem && el.suffix === '') max = Math.max(max, el.index);
  }
  return max + 1;
}

/** M2B: structural deep-equal, order-insensitive on object keys (artifact values are always JSON-shaped). */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((v, i) => deepEqual(v, b[i]));
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj);
  const bKeys = Object.keys(bObj);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((k) => Object.prototype.hasOwnProperty.call(bObj, k) && deepEqual(aObj[k], bObj[k]));
}

/** Copy at public entry points first; never freeze caller-owned inputs. */
function immutable<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) immutable(child);
    Object.freeze(value);
  }
  return value;
}
