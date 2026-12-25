/**
 * The `agent-run` orchestration core (Phase 3) — the detached, self-leasing
 * worker that HOSTS one step agent instead of stamping a file for someone else
 * to run.
 *
 * It is `src/exec/loop.ts` for AGENT orders: same shared lease loop, same
 * first-contact race, same `mapNoHold`, same `stop()` guard, every side effect
 * injected (hub, adapter resolution, step material, session-store writer,
 * sleep/clock, output sinks) so tests drive it with fakes and no real process.
 *
 * ══ THE INVARIANT ══
 *
 * The step agent signals TASK completion by calling the `submit` MCP tool inside
 * the mounted `owenloop work hold --mcp` grandchild. This worker learns of that ONLY
 * from the hub lease outcome — `createLeaseLoop().run()` resolving `'completed'`,
 * or a direct `hub.getOrder` seeing `lease.outcome`. The harness stream
 * (`AgentEvent`) and the SETTLING of `adapter.start()` are telemetry and
 * liveness only, and are never evidence of task success or failure.
 *
 * The trap this design exists to avoid: `start()` resolves at TURN end, which
 * happens within milliseconds of the agent calling `submit`, while the worker's
 * next lease heartbeat may be a full `heartbeatIntervalMs` away. A worker that
 * read "`start()` settled with no outcome yet" as "the agent did not submit"
 * would RELEASE a run that had just completed, and the hub would re-offer a
 * closed order. So `start()` settling never releases. It only:
 *
 *   1. writes the session record `turn-ended`; then
 *   2. enters the bounded CONFIRM phase (`confirmOutcome` below), racing the
 *      lease loop against a short-cadence `hub.getOrder` poll.
 *
 * ══ THE CLOSED CONTRACT QUESTION ══
 *
 * `docs/agent-runner.md` recorded the promise-settle semantics of a non-resume
 * harness failure as OPEN: `start()` may reject with a plain `Error`, or resolve
 * after emitting `exited`. As the single caller, Phase 3 CLOSES it: BOTH settle
 * paths are treated identically — each writes `turn-ended` and enters the
 * confirm phase, and neither is read as success or failure. Nothing in this file
 * branches on the settle shape.
 *
 * ══ PHASE 4: RESUME ON REJECTION ══
 *
 * Until Phase 4 this loop only ever called `adapter.start(...)`, so a re-offer —
 * including a REJECTION re-offer, where the agent needs to hear three sentences
 * of feedback about work it already did — paid for a whole cold start with the
 * whole brief. `chooseTurn` below now picks one of two paths per firing:
 *
 *   RESUME — `adapter.deliver(prevRef, <the rejection delta>, ...)`. The provider
 *     still holds the original brief, the file reads, the tool results and the
 *     prior submission, so the message is ONLY what is new. Same session token,
 *     `attempt` incremented.
 *   COLD REPLAY — `adapter.start(<brief + a trailing rejection section>, ...)`.
 *     A new session, a new token, `attempt` incremented all the same.
 *
 * The resume/replay decision is spelled out in `chooseTurn`'s own comment. A
 * resume that the provider refuses (`ResumeUnavailableError`) falls back to a
 * cold replay WITHIN THE SAME FIRING — the order is still leased, so handing it
 * back would waste a whole re-offer cycle to learn something already known.
 */
import { resolve } from 'node:path';

import { sanitizePortableHostText } from '../host/authority.ts';
import { effortRank } from '../host/policy.ts';
import type { ManagedShiftPolicySnapshot } from '../host/snapshot.ts';
import { isExistingDirectory, isWorkdirAllowed } from './workdir.ts';

import { createApprovalRequester } from './approvals.ts';

import { createLeaseLoop, type LeaseLoop, type LeaseLoopOptions, type LeaseOutcome } from '../lease/loop.ts';
import type { HubClient } from '../hub/client.ts';
import { HubError, type ContactHolder, type GetOrderResponse, type HeartbeatProgress, type OrderPacket, type ResolutionPayload } from '../hub/types.ts';
import type { ConsumedVerifier } from '../consumed-verifier.ts';
import type { TrustedInputAdmission } from '../hosted/trusted-input-admission.ts';
import type { NormalizedStepSpec } from '../bundle/types.ts';
import type {
  AgentEvent,
  DeliverArgs,
  HarnessAdapter,
  HarnessRecoveryPolicy,
  HarnessSessionRef,
  PreparedStreamContinuation,
  StartArgs,
} from '../harness/contract.ts';
import { HarnessStreamDisconnectedError, HarnessTurnError, isHarnessTurnError, isResumeUnavailable } from '../harness/contract.ts';
import { preflightStepPermissions } from '../harness/permissions.ts';
import {
  normalizeConsumedFingerprint,
  orderId,
  type SessionRecord,
  type RecoveryCheckpoint,
  type RecoveryPhase,
  type SessionStatus,
  type SessionTaskRef,
} from '../harness/session-store.ts';
import {
  buildOwenloopMcp,
  renderColdRecoveryAppendix,
  renderBrief,
  renderRecoveryWake,
  renderRejection,
  renderReplayBrief,
  type BriefSpec,
} from './brief.ts';
import {
  resolveCapabilityCandidates,
  type CapabilityMatch,
  type Roster,
  type RosterCandidate,
} from './capability-model.ts';
import {
  isAuthError,
  isQuotaOrRateLimitError,
  selectCandidateWithQuota,
  type CandidateSelectionConfig,
  type QuotaCacheFile,
  type QuotaPoolSnapshot,
} from '../harness/quota.ts';
import type { MergedRoster } from '../settings/roster.ts';

/** Consecutive idle-timeout failures on one session token before sticky resume is broken. */
export const MAX_SESSION_IDLE_TIMEOUTS = 2;

interface ConsumedInputChange {
  path: string;
  previousVersion?: number;
  currentVersion?: number;
}

/**
 * Diff two normalized consumed-input version maps in deterministic code-point
 * key order. Returns `[]` when either side is absent so legacy rows without
 * `consumedFingerprint` (or fingerprint-less packets) fail safe to cold start.
 */
function diffConsumedFingerprints(
  previous: Record<string, number> | undefined,
  current: Record<string, number> | undefined,
): ConsumedInputChange[] {
  if (previous === undefined || current === undefined) return [];
  const pathSet = new Set<string>([...Object.keys(previous), ...Object.keys(current)]);
  const paths = [...pathSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const changes: ConsumedInputChange[] = [];
  for (const path of paths) {
    const prevVersion = Object.prototype.hasOwnProperty.call(previous, path) ? previous[path] : undefined;
    const currVersion = Object.prototype.hasOwnProperty.call(current, path) ? current[path] : undefined;
    if (prevVersion === currVersion) continue;
    changes.push({
      path,
      ...(prevVersion !== undefined ? { previousVersion: prevVersion } : {}),
      ...(currVersion !== undefined ? { currentVersion: currVersion } : {}),
    });
  }
  return changes;
}

/** Concise structured continuation prompt naming changed upstream input paths. */
function formatConsumedInputContinuation(changes: readonly ConsumedInputChange[]): string {
  if (changes.length === 0) return '';
  const items = changes.map((c) => {
    if (c.previousVersion !== undefined && c.currentVersion !== undefined) {
      return `${c.path} (v${c.previousVersion} -> v${c.currentVersion})`;
    }
    if (c.currentVersion !== undefined) {
      return `${c.path} (added v${c.currentVersion})`;
    }
    return `${c.path} (removed v${c.previousVersion})`;
  });
  return (
    `Upstream input(s) updated: ${items.join(', ')}. ` +
    'Call get_order to inspect the updated inputs and continue from your existing workspace state without resetting or amending previously published commits.'
  );
}

/** Discriminated result of one worker life; the role maps these to exit codes. */
export type AgentRunOutcome =
  | 'submitted' // the hub reported an outcome — the agent's submit landed (exit 0)
  | 'held' // bounded provider recovery exhausted and producer-side ask held the artifact (exit 0)
  | 'completed' // the order had already finished at first contact (exit 0)
  | 'misroute' // null packet, or a command order — released, not ours (exit 1)
  | 'workdir-denied' // the order named a cwd outside this machine's declared roots — released (exit 1)
  | 'workdir-missing' // the order named a cwd that no longer exists on this machine — released (exit 1)
  | 'no-template' // no cached bundle / no step spec for the step (exit 1)
  | 'no-harness' // the resolved harness id names no registered adapter (exit 1)
  | 'incompatible-harness-policy' // selected adapter cannot enforce the restrictions (exit 1)
  | 'unstamped-order' // a capability-bearing order had no usable hub crew stamp (exit 1)
  | 'unresolvable-crew' // a stamped crew's local roster could not be read (exit 1)
  | 'unresolvable-capability' // no settings row for the order's capabilities (exit 1)
  | 'unverified-consumed' // dynamic values or rejection reasons failed verification (exit 1)
  | 'session-store-failed' // durable active-row gate failed before provider work (exit 1)
  | 'no-submit' // the turn ended and the confirm grace expired with no outcome (exit 1)
  | 'killed' // a signal aimed at the worker tore the session down + released (exit 1)
  | 'lease-lost' // the lease went terminal without an outcome (exit 1)
  | 'ownership-error' // 403 — the run is not ours (exit 1)
  | 'hub-unreachable' // transient failures spanned the window (exit 1)
  | 'stopped'; // stop() arrived before the hold was established (exit 1)

/**
 * Locate the normalized step spec for an order. Injected because the lookup is
 * I/O (the verified workflow store) and because resolving the local definition
 * is the role's business, not the loop's. `null` means instruction resolution
 * refused; the loop releases and leaves the order for the pickup window.
 *
 * The spec arrives already normalized from the verified `StepDef` — brief,
 * harness id, and `StepPermissions`. The loop stays vendor-neutral: it never
 * reaches into a step definition's extension bag, so there is no key to name.
 */
export type StepLoader = (order: OrderPacket, witnessedInputs: boolean) => Promise<NormalizedStepSpec | null>;

/**
 * The outcome of resolving which adapter hosts this step agent.
 *
 * The loop never reads a registry and never names a harness: the role
 * (`src/roles/agent-run.ts`, the composition root) owns the precedence:
 * selected roster candidate > `--harness` > step harness > registered
 * default. The selected harness is supplied separately because routing decides
 * it before adapter resolution.
 * `registered` is only ever used to make the failure message actionable.
 */
export interface AdapterResolution {
  id: string;
  adapter?: HarnessAdapter;
  registered: string[];
}

/** The two harness inputs are rank 1 (roster) and rank 3 (step definition). */
export type AdapterResolver = (
  chosenHarness: string | undefined,
  stepHarness: string | undefined,
) => AdapterResolution;

/** Outcome of turning a STAMPED crew name list into merged rosters. */
export type CrewRosterResolution =
  | { ok: true; rosters: readonly MergedRoster[] }
  | { ok: false; crew: string; detail: string };

/**
 * Turns the crews the HUB STAMPED on an order into merged rosters, in the
 * stamped order. Injected by the role so the loop stays free of filesystem and
 * environment reads.
 */
export type CrewRosterResolver = (crews: readonly string[]) => CrewRosterResolution;

/** Default confirm-phase cadence: one `get_order` per second. */
export const DEFAULT_CONFIRM_INTERVAL_MS = 1_000;
/** Default confirm-phase bound: give the hub 15s to show the submit's outcome. */
export const DEFAULT_SUBMIT_GRACE_MS = 15_000;
/** Recovery cleanup is best-effort and must never hold a settled worker forever. */
const DEFAULT_RECOVERY_STOP_GRACE_MS = 5_000;
/** Keep capability-silent release diagnostics useful without growing worker logs without bound. */
const HARNESS_FAILURE_TAIL_SIZE = 4;
const HARNESS_FAILURE_FRAGMENT_CAP = 700;
const HARNESS_FAILURE_TAIL_CAP = 2_000;
const NO_SUBMIT_RELEASE_REASON_CAP = 240;
const SELECTION_REASON_CAP = 256;
const PROGRESS_DELTA_LINE_CAP = 2_000;
const HEARTBEAT_TOOL_NAME_CAP = 64;
const TERMINAL_TOOL_WORDS = new Set(['completed', 'failed', 'cancelled', 'canceled', 'error', 'denied']);
const ACTIVE_TOOL_WORDS = new Set(['in_progress', 'pending', 'running', 'started']);

const RELEASE_SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu, '$1[REDACTED]'],
  [/\bsk-[A-Za-z0-9_-]{12,}/gu, '[REDACTED]'],
  [/\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{16,}/gu, '[REDACTED]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/gu, '[REDACTED]'],
  [/\bxox[bpas]-[A-Za-z0-9-]{10,}/gu, '[REDACTED]'],
  [/\bolp_[A-Za-z0-9_-]{8,}/gu, '[REDACTED]'],
];

/** Redact common credential/token patterns before sending failure context off-host. */
export function redactReleaseSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of RELEASE_SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export interface AgentRunLoopOptions {
  hub: HubClient;
  workflow: string;
  run: string;
  /** The worker's holder tag `{kind:'exec', id}` — `'exec'` is drain-exempt. */
  holder: ContactHolder;
  /** Hub origin — rides the mounted work-holder's `--origin`. */
  origin: string;
  /** Scoped Identity account — rides the mounted work-holder's `--as`. */
  account: string;
  /** Advisory Shift attribution — rides `--shift=<cid>` (may be absent). */
  shiftId?: string;
  /** Stable Shift ownership name — persisted on every session row when present. */
  shiftName?: string;
  /** Stable Shift owner key — survives generated per-boot public names. */
  shiftOwner?: string;
  /** cwd for the step agent when the order packet carries no `workdir`. */
  cwd: string;
  /**
   * The directories this MACHINE's operator declared as places work may happen,
   * already resolved to absolute paths by `resolveAllowedWorkdirRoots`.
   *
   * NOT `workRoot`. `workRoot` is the single directory owenloop CREATES worktrees
   * under; this is the set of directories an ORDER is permitted to name as its
   * cwd. UNSET or EMPTY means NO RESTRICTION.
   */
  allowedWorkdirRoots?: string[];
  loadStep: StepLoader;
  resolveAdapter: AdapterResolver;
  /**
   * Resolves the crews the hub stamped on the order. REQUIRED — this loop has
   * no crew source other than the order's stamp.
   */
  resolveCrewRosters: CrewRosterResolver;
  /**
   * Phase-1 availability is adapter-registry membership at the composition
   * root. A real binary/credential probe needs new adapter-contract surface.
   */
  harnessAvailable: (harnessId: string) => boolean;
  /** Gate dynamic values and rejection reasons before any prompt rendering. */
  consumedVerifier?: ConsumedVerifier;
  /** Independently witness the order before opening the model session. */
  observeNativeOrder?: (order: OrderPacket, signal: AbortSignal) => Promise<TrustedInputAdmission>;
  /** Append one session record. Wired to `appendSession` by the role. */
  appendSession: (rec: SessionRecord) => void;
  /**
   * The attempt number for this engine TASK — `(workflow, step, key)`, not
   * `(workflow, run, step)`. Wired to `latestForTask`. Keyed on the task because
   * the hub re-mints `run` on every firing: keyed on the run this could only ever
   * return 1, and it did, for every firing this machine has ever executed.
   */
  nextAttempt: (task: SessionTaskRef) => number;
  /**
   * PHASE 4 — the last session record for this engine TASK, or `null` when the
   * task has never run here. Wired to `latestForTask(sessionsFile, ...)` by the
   * role, the same reader `nextAttempt` already uses.
   *
   * It is what makes a resume possible at all: the prior `token` to resume, the
   * `harness` that minted it, the `cwd` it is scoped to, and the
   * `deliveredReasonAt` watermark that says which reasons the session has already
   * heard. Absent (or returning `null`) ⇒ every firing is a cold start, which is
   * exactly the pre-Phase-4 behaviour.
   */
  latestSession?: (task: SessionTaskRef) => SessionRecord | null;
  /** Latest record for this exact concrete firing, used only by durable recovery. */
  latestRunSession?: (workflow: string, run: string, step: string) => SessionRecord | null;
  /**
   * Does this directory still exist? Injected for the same reason every other
   * side effect here is: a unit test drives the "the work dir was reaped, so the
   * session cannot resume" branch — and the "the order-named workdir was
   * reclaimed, so the order cannot be served" branch — without touching a
   * filesystem. Defaults to `isExistingDirectory` (`./workdir.ts`): an
   * existing DIRECTORY, so a path that became a plain file answers false.
   */
  dirExists?: (path: string) => boolean;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  now: () => number;
  random?: () => number;
  out: (line: string) => void;
  err: (line: string) => void;
  heartbeatIntervalMs?: number;
  jumpToleranceMs?: number;
  failureWindowMs?: number;
  /** Confirm-phase poll cadence (default `DEFAULT_CONFIRM_INTERVAL_MS`). */
  confirmIntervalMs?: number;
  /** Confirm-phase upper bound (default `DEFAULT_SUBMIT_GRACE_MS`). */
  submitGraceMs?: number;
  /** Recovery-only adapter cleanup bound. Test seam; production defaults to 5s. */
  recoveryStopGraceMs?: number;
  /**
   * Maximum same-session nudges when a clean turn ends without submitting to the
   * hub (`no-submit`). Defaults to 0 in the pure loop so unit tests stay explicit;
   * `agent-run` defaults to 1 so a worker that produced a final answer but forgot
   * to invoke `submit` recovers in the same session instead of cold-replaying.
   */
  noSubmitNudges?: number;
  /** Optional settings-configured ACP inactivity ceiling (ms) forwarded to adapters. */
  acpIdleTimeoutMs?: number;
  /** Opt-in machine-local candidate selection policy (defaults to `first-available`). */
  candidateSelection?: CandidateSelectionConfig;
  /** Optional sealed host policy snapshot (enforces crews, capabilities, and harnesses fail-closed). */
  hostPolicySnapshot?: ManagedShiftPolicySnapshot;
  /** Optional Operations v2 T05 K04+T02 execution guard invoked before harness handoff. */
  hostExecutionGuard?: (
    order: OrderPacket,
    stage: 'pre-handoff',
    signal?: AbortSignal,
  ) => Promise<{ ok: true } | { ok: false; code: string; reason: string }>;
  /** Read local quota cache for candidate selection; omitted falls back to empty cache. */
  readQuotaCache?: () => QuotaCacheFile;
  /** Map a roster candidate to its adapter quota pool id (default `'default'`). */
  poolForCandidate?: (candidate: RosterCandidate) => string;
  /** Persist a live `rate_limit` telemetry snapshot into the local quota cache. */
  recordQuotaEvent?: (snapshot: QuotaPoolSnapshot) => void;
  /** Record a rate-limit / quota exhaustion cooldown for `(harness, pool)`. */
  recordQuotaCooldown?: (harness: string, pool: string, detail: string) => void;
  /** Record a harness-wide authentication failure so subsequent runs hard-gate it. */
  recordQuotaAuthError?: (harness: string, detail: string) => void;
  /**
   * Predicate identifying whether an existing prior session's cwd is an
   * owenloop-managed auto-provisioned directory for this workflow that may be
   * reused across rework attempts when `packet.workdir` is absent.
   */
  isReusableAutoWorkdir?: (dir: string) => boolean;
  /**
   * Lazy auto-workdir provisioner invoked only when `packet.workdir` is absent
   * and no prior auto-provisioned directory is reused, avoiding orphaned run
   * directories/worktrees on rework attempts.
   */
  prepareAutoWorkdir?: () => string;
  /** Best-effort mtime refresh when reusing a prior auto-provisioned workdir. */
  touchWorkdir?: (dir: string) => void;
  /**
   * Lease construction seam for lifecycle-order tests. Production always uses
   * the shared lease loop; callers need not provide this.
   */
  leaseFactory?: (options: LeaseLoopOptions) => LeaseLoop;
}

export interface AgentRunLoop {
  run(): Promise<AgentRunOutcome>;
  /** Final breath: tear the session down and release. Wired to SIGINT/SIGTERM. */
  stop(reason?: string): void;
}

/** How confirmation ended. */
export type ConfirmResult = 'submitted' | 'lease-lost' | 'no-submit' | 'cancelled';

export interface ConfirmOptions {
  hub: HubClient;
  workflow: string;
  run: string;
  holder: ContactHolder;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  now: () => number;
  err: (line: string) => void;
  intervalMs: number;
  graceMs: number;
  signal?: AbortSignal;
  /**
   * Bail out early. Set once the caller's race is already decided (the lease
   * loop settled, or a signal arrived). A cancelled confirmation defers to
   * the lease outcome.
   */
  cancelled?: () => boolean;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * The owed outputs the brief renders its submit contract, attempt history and
 * escalation contract from.
 *
 * `packet.owes` is the RIGHT source and is used whenever it has anything in it:
 * it is the hub's live answer to "what does this order still owe", so on a
 * re-offer where some paths are already paid it names only the ones left, and it
 * is the only source carrying the reject counters.
 *
 * THE FALLBACK, and why it is not defensive noise. `owes` reaching this function
 * empty is a real, reachable state, not a can't-happen: the hub's order
 * projection (`projectReferenceOrder`) is a deliberate allow-list that emits
 * `owes: []` for any persisted row whose `owes` is not an array — every order
 * written before the engine emitted the field. `packet.outputs` is projected
 * from the same row and names the same paths, minus the counters. Preferring an
 * empty `owes` over a populated `outputs` would render a brief with NO submit
 * contract and NO escalation contract — silently reproducing, on exactly the old
 * runs least able to cope with it, the defect both contracts exist to close. So:
 * fall back to the paths, and let the attempt history stay silent because there
 * are genuinely no counters to report.
 *
 * An order that owes nothing under BOTH fields renders neither contract, which
 * is correct — there is no path for `submit` or `ask` to name.
 */
function briefOwes(packet: OrderPacket, step: NormalizedStepSpec): BriefSpec['owes'] {
  if (packet.owes.length > 0) {
    return packet.owes.map((owed) => {
      const declared = step.owedSchemas?.[owed.path];
      return {
	path: owed.path,
	judgmentRejects: owed.judgmentRejects,
	schemaRejects: owed.schemaRejects,
	// The shape is from the locally verified definition, never the hub's
	// adjacent, unauthenticated owes[].schema field.
	...(declared === undefined ? {} : declared),
      };
    });
  }
  // The `outputs` fallback carries paths only — no counters and no schema. A
  // hub old enough to project no `owes` is old enough to project no schema
  // either, so there is nothing lost here that was ever available.
  return packet.outputs.map((path) => ({
    path,
    ...(step.owedSchemas?.[path] ?? {}),
  }));
}

/**
 * How this order's model was decided.
 *
 *   `resolved`  — a settings row matched; `resolution` names it, plus the model
 *                 and effort the harness starts with.
 *   `refused`   — the order named capabilities and NONE of them, exact or bare,
 *                 has a row. The order is handed back; nothing launches. Plan
 *                 §5: "never a silent default model".
 *   `unrouted`  — the order named NO capabilities at all, so there is nothing to
 *                 look up. This is not a failure: a def that declares no
 *                 `modifiers:` may author capability-silent steps, and those
 *                 have always run at the harness's own default model. The loop
 *                 passes no model and no effort, exactly as it did for a step
 *                 with no authored tier before this scheme existed.
 */
export type OrderRouting =
  | {
      kind: 'resolved';
      capability: string;
      match: CapabilityMatch;
      harness: string;
      model: string;
      effort: string;
      selectionReason?: string;
    }
  | {
      kind: 'refused';
      capabilities: readonly string[];
      reason: 'harness-policy' | 'unstamped-order' | 'unresolvable-crew' | 'unresolvable-capability';
      offered?: readonly string[];
      stepHarness?: string;
      crew?: string;
      detail?: string;
    }
  | { kind: 'unrouted' };

/**
 * Resolve an order's composed capabilities against this machine's map.
 *
 * ONLY `packet.capabilities` is consulted. `packet.model` — the def's authored
 * tier name under the retired scheme — is deliberately ignored: a tier is an
 * abstract rung with no meaning left, and reading it as a model id would put a
 * literal `strong` on the wire to a vendor.
 */
export interface OrderRoutingSelectionOptions {
  config?: CandidateSelectionConfig;
  cache?: QuotaCacheFile;
  poolForCandidate?: (candidate: RosterCandidate) => string;
  now?: number;
  preferredHarness?: string;
}

export function resolveOrderRouting(
  packet: OrderPacket,
  resolveCrewRosters: CrewRosterResolver,
  stepHarness: string | undefined,
  isAvailable: (harnessId: string) => boolean,
  selection?: OrderRoutingSelectionOptions,
): OrderRouting {
  const capabilities = packet.capabilities ?? [];
  if (capabilities.length === 0) return { kind: 'unrouted' };
  const stamp = packet.crews;
  if (stamp === undefined) {
    return {
      kind: 'refused',
      capabilities,
      reason: 'unstamped-order',
      detail: 'the order carries no crews field',
    };
  }
  if (!Array.isArray(stamp) || stamp.length === 0) {
    return {
      kind: 'refused',
      capabilities,
      reason: 'unstamped-order',
      detail: `unusable crews stamp (${JSON.stringify(stamp)})`,
    };
  }
  if (stamp.some((crew) => typeof crew !== 'string' || crew.trim() === '')) {
    return {
      kind: 'refused',
      capabilities,
      reason: 'unstamped-order',
      detail: `unusable crews stamp (${JSON.stringify(stamp)})`,
    };
  }
  const resolved = resolveCrewRosters(stamp);
  if (!resolved.ok) {
    return {
      kind: 'refused',
      capabilities,
      reason: 'unresolvable-crew',
      crew: resolved.crew,
      detail: resolved.detail,
    };
  }
  let firstHarnessPolicy: { offered: readonly string[]; stepHarness: string | undefined } | undefined;
  for (const roster of resolved.rosters) {
    // Preserve arbitrary capability names through the boundary between the
    // provenance-bearing merged roster and the candidate-only selector.
    const candidateRows = Object.create(null) as Record<string, readonly import('./capability-model.ts').RosterCandidate[]>;
    for (const capability of Object.keys(roster)) {
      if (!Object.prototype.hasOwnProperty.call(roster, capability)) continue;
      candidateRows[capability] = roster[capability]!.candidates;
    }
    const candidates = resolveCapabilityCandidates(candidateRows as Roster, capabilities);
    if (candidates === undefined) continue;
    const decision = selectCandidateWithQuota({
      candidates: candidates.candidates,
      stepHarness,
      isAvailable,
      ...(selection?.poolForCandidate !== undefined ? { poolForCandidate: selection.poolForCandidate } : {}),
      ...(selection?.cache !== undefined ? { cache: selection.cache } : {}),
      ...(selection?.config !== undefined ? { config: selection.config } : {}),
      ...(selection?.now !== undefined ? { now: selection.now } : {}),
      ...(selection?.preferredHarness !== undefined ? { preferredHarness: selection.preferredHarness } : {}),
    });
    const outcome = decision.outcome;
    if (outcome.kind === 'selected') {
      return {
        kind: 'resolved',
        capability: candidates.capability,
        match: candidates.match,
        harness: outcome.candidate.harness,
        model: outcome.candidate.model,
        effort: outcome.candidate.effort,
        ...(decision.policy !== 'first-available' ? { selectionReason: decision.reason } : {}),
      };
    }
    if (outcome.kind === 'harness-policy' && firstHarnessPolicy === undefined) {
      firstHarnessPolicy = { offered: outcome.offered, stepHarness };
    }
  }
  if (firstHarnessPolicy !== undefined) {
    return {
      kind: 'refused',
      capabilities,
      reason: 'harness-policy',
      offered: firstHarnessPolicy.offered,
      ...(firstHarnessPolicy.stepHarness !== undefined ? { stepHarness: firstHarnessPolicy.stepHarness } : {}),
    };
  }
  return { kind: 'refused', capabilities, reason: 'unresolvable-capability' };
}

/**
 * Give a trailing submit its normal grace period. Return no-submit only
 * after the Hub confirms the claim is still held past that deadline.
 * Failed reads back off while the lease remains active.
 */
export async function confirmOutcome(o: ConfirmOptions): Promise<ConfirmResult> {
  const deadline = o.now() + o.graceMs;
  const cancelled = () => o.signal?.aborted === true || o.cancelled?.() === true;
  let retryMs = o.intervalMs;
  while (!cancelled()) {
    const startedAfterGrace = o.now() >= deadline;
    let delay = o.intervalMs;
    try {
      const res = await o.hub.getOrder({ workflow: o.workflow, run: o.run, holder: o.holder }, o.signal);
      if (cancelled()) break;
      if (res.lease.outcome !== undefined) return 'submitted';
      if (res.lease.claimed === false) return 'lease-lost';
      if (res.lease.claimed !== true) throw new Error('response did not confirm a held claim');
      if (startedAfterGrace) return 'no-submit';
      retryMs = o.intervalMs;
    } catch (error) {
      if (cancelled()) break;
      const retryAfter = error instanceof HubError ? error.retryAfterMs ?? 0 : 0;
      delay = Math.min(2_147_483_647, Math.max(retryMs, retryAfter));
      retryMs = Math.max(o.intervalMs, Math.min(30_000, retryMs * 2));
      o.err(`owenloop work agent-run: confirm get_order failed: ${errMsg(error)} (retrying in ${delay}ms)`);
    }
    try {
      await o.sleep(delay, o.signal);
    } catch (error) {
      if (!cancelled()) throw error;
    }
  }
  return 'cancelled';
}

export function createAgentRunLoop(opts: AgentRunLoopOptions): AgentRunLoop {
  const { hub, workflow } = opts;
  const runId = opts.run;
  const order = orderId(workflow, runId);

  let signalled = false;
  let leaseSettled = false;
  const nativeAdmissionAbort = new AbortController();
  let settledLeaseOutcome: LeaseOutcome | undefined;
  let torndown = false;
  let leasePromise: Promise<LeaseOutcome> | undefined;
  let adapter: HarnessAdapter | undefined;
  let sessionRef: HarnessSessionRef | undefined;
  let adapterId = '';
  let selectedPool = 'default';
  let stepName = '';
  /** `OrderPacket.key`, set beside `stepName` when the packet arrives. Typed
   *  `undefined`-until-known rather than defaulted to `''`, because `''` is the
   *  REAL key of an unfanned step and must not double as "not known yet". */
  let stepKey: string | undefined;
  let attempt = 1;
  let createdAt = 0;
  let recordCwd = opts.cwd;
  /** The watermark written on every record this firing produces — see
   *  `SessionRecord.deliveredReasonAt`. Carried forward from the prior record
   *  when this firing delivered no new reasons, so it can never regress. */
  let deliveredReasonAt: number | undefined;
  /** Claim-time consumed input version map written on session records; advances
   *  on cold start, resolved delivery, or confirmed submission so a failed
   *  resume deliver never swallows an upstream input update. */
  let recordedConsumedFingerprint: Record<string, number> | undefined;
  /** Consecutive idle-timeout failure streak on the active session token. */
  let sessionIdleTimeoutCount = 0;
  /** Recovery control is deliberately the only extra data persisted on recovery rows. */
  let recovery: RecoveryCheckpoint | undefined;
  let lastDurableActivityAt = 0;
  /** Captures a thrown safety-gate append from the synchronous `started` event. */
  let activePersistenceFailure: unknown;
  /**
   * Recovery control rows are a pre-dispatch safety boundary too. Activity is
   * delivered from inside an adapter, so it cannot await cleanup; this signal
   * lets the recovery race stop the exact active session and release instead of
   * misclassifying the writer failure as a provider retry.
   */
  let recoveryPersistenceFailure: unknown;
  let reportRecoveryPersistenceFailure: ((error: unknown) => void) | undefined;
  /** Provider-selected model, when a harness reports it after its synchronous start gate. */
  let runtimeModel: string | undefined;
  /** Recent unique harness diagnostics for no-submit release context and logs. */
  const harnessFailures: string[] = [];
  /** Buffered streamed text deltas flushed on newline, cap, or non-delta event. */
  let progressDeltaBuffer = '';
  /** Advisory heartbeat progress state (observability only). */
  let progressPhase: 'starting' | 'running_tool' | 'waiting_model' | 'confirming' = 'starting';
  let progressDetail: string | undefined;
  let lastProgressActivityAt: number = opts.now();

  function oneLine(text: string): string {
    return text.replace(/\s+/gu, ' ').trim();
  }

  function truncateChars(text: string, maxChars: number): string {
    const clean = oneLine(text);
    return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
  }

  function flushProgressDelta(): void {
    if (progressDeltaBuffer === '') return;
    const cleaned = progressDeltaBuffer.replace(/\r$/u, '');
    progressDeltaBuffer = '';
    if (cleaned !== '') opts.err(`owenloop work agent-run: ${cleaned}`);
  }

  function appendProgressDelta(chunk: string): void {
    progressDeltaBuffer += chunk;
    let nl = progressDeltaBuffer.indexOf('\n');
    while (nl !== -1) {
      const line = progressDeltaBuffer.slice(0, nl).replace(/\r$/u, '');
      progressDeltaBuffer = progressDeltaBuffer.slice(nl + 1);
      if (line !== '') opts.err(`owenloop work agent-run: ${line}`);
      nl = progressDeltaBuffer.indexOf('\n');
    }
    while (progressDeltaBuffer.length >= PROGRESS_DELTA_LINE_CAP) {
      const piece = progressDeltaBuffer.slice(0, PROGRESS_DELTA_LINE_CAP);
      progressDeltaBuffer = progressDeltaBuffer.slice(PROGRESS_DELTA_LINE_CAP);
      opts.err(`owenloop work agent-run: ${piece}`);
    }
  }

  function safeToolName(name: string | undefined): string | undefined {
    if (name === undefined) return undefined;
    const clean = oneLine(name).replace(/[^A-Za-z0-9_.:/@ -]/gu, '').trim();
    if (clean === '') return undefined;
    return clean.length > HEARTBEAT_TOOL_NAME_CAP
      ? `${clean.slice(0, HEARTBEAT_TOOL_NAME_CAP - 1)}…`
      : clean;
  }

  function updateProgressFromEvent(e: Extract<AgentEvent, { kind: 'progress' }>): void {
    lastProgressActivityAt = opts.now();
    // Prefer explicit structured tool metadata when provided by an adapter:
    // completely unambiguous even for multi-word tool names and guaranteed
    // free of raw tool arguments or command text.
    if (e.tool !== undefined) {
      if (e.tool.status === 'ended') {
        progressPhase = 'waiting_model';
        progressDetail = undefined;
      } else {
        progressPhase = 'running_tool';
        progressDetail = safeToolName(e.tool.name);
      }
      return;
    }

    const trimmed = e.text.trim().replace(/^\[subagent:[^\]]+\]\s+/u, '');
    if (trimmed.startsWith('tool_result ')) {
      progressPhase = 'waiting_model';
      progressDetail = undefined;
      return;
    }
    if (trimmed.startsWith('tool_use ')) {
      const tokens = trimmed.split(/\s+/u);
      progressPhase = 'running_tool';
      progressDetail = safeToolName(tokens[1]);
      return;
    }
    if (trimmed.startsWith('item/started ') || trimmed.startsWith('item/completed ')) {
      const tokens = trimmed.split(/\s+/u);
      const isItemCompleted = trimmed.startsWith('item/completed ');
      const itemKind = tokens[1] ?? '';
      if (isItemCompleted || itemKind === 'userMessage' || itemKind === 'reasoning' || itemKind === 'agentMessage') {
        progressPhase = 'waiting_model';
        progressDetail = undefined;
      } else {
        progressPhase = 'running_tool';
        progressDetail = safeToolName(itemKind);
      }
      return;
    }
    if (trimmed.startsWith('tool_call ') || trimmed.startsWith('tool_call_update ')) {
      // Strip any trailing metadata clauses (e.g. locations=[...]) and scan
      // tokens after the prefix for an ACP status word so multi-word tool names
      // still parse cleanly without ever leaking arguments into `detail`.
      const withoutMeta = trimmed.replace(/\s+(?:locations|cmd|title)=.*$/u, '');
      const tokens = withoutMeta.split(/\s+/u).slice(1);
      let statusIdx = -1;
      let isTerminal = false;
      for (let i = 0; i < tokens.length; i++) {
        const lower = tokens[i]!.toLowerCase();
        if (TERMINAL_TOOL_WORDS.has(lower)) {
          statusIdx = i;
          isTerminal = true;
          break;
        }
        if (ACTIVE_TOOL_WORDS.has(lower)) {
          statusIdx = i;
          break;
        }
      }
      if (isTerminal) {
        progressPhase = 'waiting_model';
        progressDetail = undefined;
      } else {
        const nameTokens = statusIdx > 0 ? tokens.slice(0, statusIdx) : tokens.slice(0, 1);
        progressPhase = 'running_tool';
        progressDetail = safeToolName(nameTokens.join(' '));
      }
      return;
    }
    if (progressPhase === 'starting') {
      progressPhase = 'waiting_model';
    }
  }

  function formatNoSubmitReleaseReason(prefix: string): string {
    const tail = harnessFailureTail();
    if (tail === undefined) return prefix;
    const combined = `${prefix}: ${redactReleaseSecrets(tail)}`;
    return combined.length > NO_SUBMIT_RELEASE_REASON_CAP
      ? `${combined.slice(0, NO_SUBMIT_RELEASE_REASON_CAP - 1)}…`
      : combined;
  }

  function bounded(text: string): string {
    const line = oneLine(text);
    return line.length > HARNESS_FAILURE_FRAGMENT_CAP
      ? `${line.slice(0, HARNESS_FAILURE_FRAGMENT_CAP)}…`
      : line;
  }

  function rememberRuntimeModel(model: string | undefined): void {
    if (model === undefined) return;
    const normalized = bounded(model);
    if (normalized !== '') runtimeModel = normalized;
  }

  function rememberHarnessFailure(failure: string | undefined): void {
    if (failure === undefined) return;
    const normalized = bounded(failure);
    if (normalized === '') return;
    const previous = harnessFailures.indexOf(normalized);
    if (previous >= 0) harnessFailures.splice(previous, 1);
    harnessFailures.push(normalized);
    if (harnessFailures.length > HARNESS_FAILURE_TAIL_SIZE) harnessFailures.shift();
    if (adapterId !== '' && isAuthError(normalized)) {
      opts.recordQuotaAuthError?.(adapterId, normalized);
    }
  }

  function harnessFailureTail(): string | undefined {
    if (harnessFailures.length === 0) return undefined;
    const tail = harnessFailures.join(' | ');
    return tail.length > HARNESS_FAILURE_TAIL_CAP
      ? `${tail.slice(0, HARNESS_FAILURE_TAIL_CAP - 1)}…`
      : tail;
  }

  let resolveOrder: ((res: GetOrderResponse) => void) | undefined;
  const orderReady = new Promise<GetOrderResponse>((r) => {
    resolveOrder = r;
  });

  const lease = (opts.leaseFactory ?? createLeaseLoop)({
    hub,
    workflow,
    run: runId,
    role: 'agent-run',
    holder: opts.holder,
    onOrder: (res) => resolveOrder?.(res),
    getProgress: (): HeartbeatProgress => ({
      phase: progressPhase,
      ...(progressDetail !== undefined && recovery === undefined ? { detail: progressDetail } : {}),
      lastActivityAt: lastProgressActivityAt,
    }),
    sleep: opts.sleep,
    now: opts.now,
    out: opts.out,
    err: opts.err,
    ...(opts.random !== undefined ? { random: opts.random } : {}),
    ...(opts.heartbeatIntervalMs !== undefined ? { heartbeatIntervalMs: opts.heartbeatIntervalMs } : {}),
    ...(opts.jumpToleranceMs !== undefined ? { jumpToleranceMs: opts.jumpToleranceMs } : {}),
    ...(opts.failureWindowMs !== undefined ? { failureWindowMs: opts.failureWindowMs } : {}),
  });

  type LeaseEnded = { t: 'lease'; o: LeaseOutcome };

  async function raceHeld<T>(work: Promise<T>, activeLease: Promise<LeaseOutcome>): Promise<T | LeaseEnded> {
    const signal = nativeAdmissionAbort.signal;
    let abort: (() => void) | undefined;
    const ended = new Promise<LeaseEnded>((resolve, reject) => {
      abort = () => { void activeLease.then(o => resolve({ t: 'lease', o }), reject); };
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    });
    try {
      return await Promise.race([work, ended]);
    } finally {
      if (abort !== undefined) signal.removeEventListener('abort', abort);
    }
  }

  async function confirmWhileHeld(activeLease: Promise<LeaseOutcome>, graceMs = opts.submitGraceMs ?? DEFAULT_SUBMIT_GRACE_MS) {
    progressPhase = 'confirming';
    progressDetail = undefined;
    lastProgressActivityAt = opts.now();
    const confirmation = new AbortController();
    try {
      return await raceHeld(
	confirmOutcome({
	  hub,
	  workflow,
	  run: runId,
	  holder: opts.holder,
	  sleep: opts.sleep,
	  now: opts.now,
	  err: opts.err,
	  intervalMs: opts.confirmIntervalMs ?? DEFAULT_CONFIRM_INTERVAL_MS,
	  graceMs,
	  signal: confirmation.signal,
	  cancelled: () => signalled || leaseSettled,
	}).then(async v => v === 'cancelled'
	  ? { t: 'lease' as const, o: await activeLease }
	  : { t: 'confirm' as const, v }),
	activeLease,
      );
    } finally {
      confirmation.abort();
    }
  }

  /**
   * Append one session record. `harness`/`token` come from the `started` event's
   * ref when there is one; before that event (a harness that died on launch)
   * they fall back to the resolved adapter id and an empty token, so the store
   * still shows the attempt existed and died.
   */
  function record(status: SessionStatus): void {
    if (stepName === '') return; // no order packet yet — nothing to key a record by
    const at = opts.now();
    if (createdAt === 0) createdAt = at;
    opts.appendSession({
      workflow,
      run: runId,
      step: stepName,
      // Written whenever the packet is known — which, given the guard above, is
      // always. The conditional spread exists so the field is OMITTED rather
      // than forged if that ever stops being true: an absent `key` means "cannot
      // be attributed to a task" and costs a cold start, while a wrong `key`
      // would hand a worker another task's session.
      ...(stepKey !== undefined ? { key: stepKey } : {}),
      order,
      attempt,
      harness: sessionRef?.harness ?? adapterId,
      pid: process.pid,
      ...(opts.shiftName !== undefined && opts.shiftName !== '' ? { shiftName: opts.shiftName } : {}),
      ...(opts.shiftOwner !== undefined && opts.shiftOwner !== '' ? { shiftOwner: opts.shiftOwner } : {}),
      ...(opts.shiftId !== undefined && opts.shiftId !== '' ? { shiftId: opts.shiftId } : {}),
      token: sessionRef?.token ?? '',
      cwd: recordCwd,
      status,
      createdAt,
      ...(deliveredReasonAt !== undefined ? { deliveredReasonAt } : {}),
      ...(recovery !== undefined ? { recovery } : {}),
      ...(sessionIdleTimeoutCount > 0 ? { idleTimeoutCount: sessionIdleTimeoutCount } : {}),
      ...(recordedConsumedFingerprint !== undefined ? { consumedFingerprint: recordedConsumedFingerprint } : {}),
      updatedAt: at,
    });
  }

  /** Stop one recovery session without allowing provider cleanup to hang the worker. */
  async function stopRecoverySession(ref: HarnessSessionRef): Promise<void> {
	if (adapter === undefined) return;
	const activeAdapter = adapter;
	let timedOut = false;
	const stopping = Promise.resolve()
	  .then(() => activeAdapter.stop(ref))
	  .then(
		() => 'stopped' as const,
		() => {
		  if (!timedOut) {
			opts.err('owenloop work agent-run: recovery session stop failed (details redacted; ignored)');
		  }
		  return 'failed' as const;
		},
	  );
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<'timeout'>((resolve) => {
	  timer = setTimeout(
		() => resolve('timeout'),
		opts.recoveryStopGraceMs ?? DEFAULT_RECOVERY_STOP_GRACE_MS,
	  );
	});
	const result = await Promise.race([stopping, timeout]);
	if (timer !== undefined) clearTimeout(timer);
	if (result === 'timeout') {
	  timedOut = true;
	  opts.err('owenloop work agent-run: recovery session stop timed out (details redacted; ignored)');
	}
  }

  /**
   * Tear the harness session down. Guarded so the signal path and the normal
   * end-of-run path together still stop the session exactly once; never throws.
   */
  async function teardown(): Promise<void> {
    flushProgressDelta();
    if (adapter === undefined || sessionRef === undefined || torndown) return;
    torndown = true;
	if (recovery !== undefined) {
	  const ref = sessionRef;
	  sessionRef = undefined;
	  await stopRecoverySession(ref);
	  return;
	}
    try {
      await adapter.stop(sessionRef);
    } catch (e) {
	  opts.err(`owenloop work agent-run: adapter stop failed: ${errMsg(e)} (ignored)`);
    }
  }

  /** A first-contact / no-hold lease outcome → worker outcome. Mirrors exec. */
  function mapNoHold(o: LeaseOutcome): AgentRunOutcome {
    switch (o) {
      case 'completed':
        return 'completed';
      case 'ownership-error':
        return 'ownership-error';
      case 'hub-unreachable':
        return 'hub-unreachable';
      case 'lease-lost':
        return 'lease-lost';
      case 'stopped':
        return signalled ? 'killed' : 'stopped';
      case 'released':
      case 'release-failed':
        // stop() with release fired before the hold was ever established.
        return 'killed';
    }
  }

  /**
   * A lease outcome observed while the turn was still running.
   *
   * `'completed'` here is a SUCCESS, not a failure: the agent called `submit`
   * and the lease loop's heartbeat saw the outcome before the model turn ended.
   */
  function mapLeaseDuringTurn(o: LeaseOutcome): AgentRunOutcome {
    if (o === 'completed') return 'submitted';
    if (o === 'ownership-error') return 'ownership-error';
    if (o === 'hub-unreachable') return 'hub-unreachable';
    return 'lease-lost';
  }

  /** Log one harness event. Telemetry only — nothing here decides an outcome. */
  function onEvent(e: AgentEvent): void {
    switch (e.kind) {
      case 'started':
        flushProgressDelta();
        sessionRef = e.ref;
        progressPhase = 'waiting_model';
        progressDetail = undefined;
        lastProgressActivityAt = opts.now();
		if (recovery === undefined) rememberRuntimeModel(e.model);
        opts.err(`owenloop work agent-run: session started for ${order} (harness '${e.ref.harness}')`);
	// This synchronous event is the cold-start gate. The adapter must not
	// begin provider work until the callback returns. A thrown durable append
	// therefore aborts the turn before delivery and is handled separately
	// from an ordinary harness failure below.
	try {
	  record('active');
	} catch (error) {
	  activePersistenceFailure = error;
	  throw error;
	}
        return;
      case 'progress':
        updateProgressFromEvent(e);
		// Recovery logs are a payload-free control surface. The selected adapter
		// suppresses provider prose at source; this second boundary prevents a future
		// adapter regression from printing it through the generic worker logger.
		if (recovery !== undefined) return;
		rememberRuntimeModel(e.model);
	rememberHarnessFailure(e.failure);
        if (e.delta === true && e.failure === undefined) {
          appendProgressDelta(e.text);
          return;
        }
        flushProgressDelta();
        opts.err(`owenloop work agent-run: ${e.text}`);
        return;
      case 'assistant_response':
        flushProgressDelta();
        lastProgressActivityAt = opts.now();
        // The eval uses this typed event as report evidence. Regular work must
        // not persist this additional unbounded copy merely because an adapter
        // surfaced it. Existing adapter-owned, capped progress telemetry remains
        // unchanged and is still logged by the `progress` case above.
        opts.err('owenloop work agent-run: final response evidence received (redacted)');
        return;
      case 'needs_input':
        flushProgressDelta();
        lastProgressActivityAt = opts.now();
		if (recovery !== undefined) {
		  opts.err('owenloop work agent-run: recovery harness requested input (details redacted)');
		  return;
		}
        opts.err(
          `owenloop work agent-run: WARNING the step agent asked for input and this contract has no reply channel — ${e.question}`,
        );
        return;
      case 'activity':
        lastProgressActivityAt = e.at;
				if (recovery !== undefined) {
					recovery = { ...recovery, lastActivityAt: e.at, deadlineAt: e.deadlineAt };
					// SDK partial events may arrive per token. Keep the in-memory deadline
					// exact while bounding durable control writes to one per five seconds.
						if (e.at - lastDurableActivityAt >= 5_000) {
							lastDurableActivityAt = e.at;
							try {
								record('active');
							} catch (error) {
								recoveryPersistenceFailure ??= error;
								reportRecoveryPersistenceFailure?.(error);
								void teardown();
							}
						}
				}
				return;
      case 'turn_ended':
        flushProgressDelta();
        progressPhase = 'confirming';
        progressDetail = undefined;
        lastProgressActivityAt = opts.now();
        opts.err(`owenloop work agent-run: turn ended for ${order} (telemetry — the hub decides the outcome)`);
        return;
      case 'rate_limit':
        if (adapterId !== '' && opts.recordQuotaEvent !== undefined) {
          opts.recordQuotaEvent({
            harness: adapterId,
            pool: e.pool,
            status: e.status,
            ...(e.shortWindow !== undefined ? { shortWindow: e.shortWindow } : {}),
            ...(e.longWindow !== undefined ? { longWindow: e.longWindow } : {}),
            observedAt: opts.now(),
            source: 'live-event',
            ...(e.cooldownUntil !== undefined ? { cooldownUntil: e.cooldownUntil } : {}),
            ...(e.detail !== undefined ? { detail: e.detail } : {}),
          });
          flushProgressDelta();
          const parts = [`harness=${adapterId}`, `pool=${e.pool}`, `status=${e.status}`];
          if (e.shortWindow !== undefined) {
            parts.push(`short=${Math.round(e.shortWindow.remainingFraction * 100)}%`);
          }
          if (e.longWindow !== undefined) {
            parts.push(`long=${Math.round(e.longWindow.remainingFraction * 100)}%`);
          }
          if (e.cooldownUntil !== undefined) {
            parts.push(`cooldownUntil=${new Date(e.cooldownUntil).toISOString()}`);
          }
          if (recovery === undefined && e.detail !== undefined && e.detail !== '') {
            parts.push(`detail=${truncateChars(e.detail, 120)}`);
          }
          opts.err(`owenloop work agent-run: rate_limit updated quota cache (${parts.join(', ')})`);
        }
        return;
      case 'exited':
        flushProgressDelta();
        lastProgressActivityAt = opts.now();
		if (recovery !== undefined) return;
		rememberHarnessFailure(e.error);
		if (e.error !== undefined && adapterId !== '' && isQuotaOrRateLimitError(e.error)) {
		  opts.recordQuotaCooldown?.(adapterId, selectedPool, e.error);
		}
	if (e.error === undefined && e.exitCode !== null && e.exitCode !== 0) {
	  rememberHarnessFailure(`harness exited with code ${String(e.exitCode)}`);
	}
        opts.err(
          `owenloop work agent-run: harness exited (code ${String(e.exitCode)}${e.error !== undefined ? `, ${e.error}` : ''}) — telemetry only, ignored for the outcome`,
        );
        return;
    }
  }

  /**
   * Tell the hub what this shift resolved the order to (plan §6), before the
   * harness launches.
   *
   * BEST EFFORT, ALWAYS. A hub that is unreachable, older than the verb, or
   * simply erroring must never be able to stop work the shift is otherwise
   * ready to do — the report is observability, not a gate, and the hub's own
   * verb says so. A failure is logged and swallowed.
   *
   * An `unrouted` order is not reported at all: the payload's `capability` is
   * required and non-empty on the hub side, and there is no capability to name.
   */
  async function reportResolution(routing: OrderRouting): Promise<void> {
    if (routing.kind === 'unrouted') return;
    const selectionReason =
      routing.kind === 'resolved' && routing.selectionReason !== undefined
        ? truncateChars(routing.selectionReason, SELECTION_REASON_CAP)
        : undefined;
    const payload: ResolutionPayload =
      routing.kind === 'resolved'
        ? {
            capability: routing.capability,
            match: routing.match,
            model: routing.model,
            effort: routing.effort,
            harness: routing.harness,
            ...(selectionReason !== undefined && selectionReason !== '' ? { selectionReason } : {}),
          }
        : // The refusal names the capability the order was OFFERED under — the
          // first one — because that is the row an operator has to add. Model
          // and effort are absent: nothing was selected.
          { capability: routing.capabilities[0] ?? '', match: 'refused' };
    try {
      await opts.hub.reportResolution({ workflow, run: runId, resolution: payload });
    } catch (e) {
      opts.err(`owenloop work agent-run: reporting the resolution for ${order} failed (continuing): ${errMsg(e)}`);
    }
  }

  /** Release and finish. Used by every path that hands the order back. */
  async function releaseWith(reason: string, outcome: AgentRunOutcome): Promise<AgentRunOutcome> {
    lease.stop(reason);
    await leasePromise;
    return outcome;
  }

  async function run(): Promise<AgentRunOutcome> {
    leasePromise = lease.run();
    void leasePromise.then((outcome) => {
      leaseSettled = true;
      settledLeaseOutcome = outcome;
      nativeAdmissionAbort.abort();
    });

    // First contact race: the order arrives (hold established), or the lease
    // resolves terminally before we ever established it.
    const first = await Promise.race([
      orderReady.then((res) => ({ t: 'order' as const, res })),
      leasePromise.then((o) => ({ t: 'lease' as const, o })),
    ]);
    if (first.t === 'lease') return mapNoHold(first.o);

    const privateOrder = first.res.order;
    if (privateOrder === null || privateOrder.worker === 'command') {
      opts.err(`owenloop work agent-run: ${order} is not an agent order (misroute) — releasing`);
      return releaseWith('misroute', 'misroute');
    }

    let packet = privateOrder;
    let heldWitness: Extract<TrustedInputAdmission, { ok: true }> | undefined;
    const observeNative = opts.observeNativeOrder;
    if (observeNative !== undefined) {
      const signal = nativeAdmissionAbort.signal;
      let delay = 500;
      while (!signal.aborted) {
	let admitted: TrustedInputAdmission;
	try { admitted = await observeNative(privateOrder, signal); }
	catch { admitted = { ok: false, reason: 'reference-v2-unavailable' }; }
	if (signal.aborted) break;
	if (admitted.ok) {
	  packet = admitted.order;
	  heldWitness = admitted;
	  break;
	}
	if (!admitted.retryableTransport && !admitted.retryableObservation) {
	  opts.err(`owenloop work agent-run: trusted order refusal (${admitted.reason}) — releasing ${order}`);
	  return releaseWith('unverified-consumed', 'unverified-consumed');
	}
	const wait = Math.min(2_147_483_647, Math.max(delay, admitted.retryAfterMs ?? 0));
	opts.err(`owenloop work agent-run: trusted order read failed (${admitted.reason}) for ${order}; retrying in ${wait}ms`);
	try { await opts.sleep(wait, signal); }
	catch (error) { if (!signal.aborted) throw error; }
	delay = Math.min(30_000, delay * 2);
      }
      if (signal.aborted) return mapNoHold(settledLeaseOutcome ?? await leasePromise);
    }
    const witnessedInputs = heldWitness !== undefined;

    // Consume-side verification is the prompt boundary. Do this before loading
    // or rendering any step brief: consumed artifact values (and any explicit
    // reason-thread proofs) must pass the verifier before reaching a provider.
    const hasConsumedData =
      Object.keys(packet.consumes).length > 0
      || packet.owes.some((owed) => owed.proof !== undefined);
    if (hasConsumedData && opts.observeNativeOrder === undefined) {
      if (opts.consumedVerifier === undefined) {
        const detail =
          `consume-side verifier is not configured; dynamic values cannot be admitted to an agent prompt`;
        opts.err(`owenloop work agent-run: consumed artifact refusal (prerequisite) for ${order}: ${detail}`);
        return releaseWith('unverified-consumed', 'unverified-consumed');
      }
      try {
        const checked = await opts.consumedVerifier(packet, { hardRule: false });
        if (!checked.ok) {
          opts.err(`owenloop work agent-run: ${checked.reason} — releasing ${order}`);
          return releaseWith('unverified-consumed', 'unverified-consumed');
        }
        packet = checked.order;
        for (const warning of checked.warnings) opts.err(warning);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        opts.err(`owenloop work agent-run: consumed artifact refusal (prerequisite) for ${order}: ${detail} — releasing`);
        return releaseWith('unverified-consumed', 'unverified-consumed');
      }
    }

    stepName = packet.step;
    stepKey = packet.key;
    const currentConsumedFingerprint = normalizeConsumedFingerprint(packet.consumedFingerprint);
    const dirExistsCheck = opts.dirExists ?? isExistingDirectory;
    const prevTaskSession = opts.latestSession?.({ workflow, step: packet.step, key: packet.key }) ?? null;
    if (
      packet.workdir === undefined &&
      prevTaskSession !== null &&
      prevTaskSession.status !== 'dead' &&
      (prevTaskSession.idleTimeoutCount ?? 0) < MAX_SESSION_IDLE_TIMEOUTS &&
      prevTaskSession.token !== '' &&
      opts.isReusableAutoWorkdir?.(prevTaskSession.cwd) === true &&
      dirExistsCheck(prevTaskSession.cwd)
    ) {
      // Reuse the prior session's auto-provisioned directory for this same
      // workflow task so rework attempts can natively resume instead of cold-replaying.
      recordCwd = prevTaskSession.cwd;
      opts.touchWorkdir?.(recordCwd);
    } else if (packet.workdir !== undefined) {
      recordCwd = packet.workdir;
    } else {
      recordCwd = opts.prepareAutoWorkdir?.() ?? opts.cwd;
    }

    // MACHINE POLICY. The operator who started this shift named the directories
    // work may happen in (`owenloop shift start --work-root`, or
    // `allowedWorkdirRoots` in settings). This worker is one of only two
    // processes that ever sees `OrderPacket.workdir` — the shift's `whats_next`
    // sweep receives a `WorkOrder`, which carries no such field — so the check
    // belongs here and cannot be hoisted into dispatch.
    //
    // RELEASED, not failed, and BEFORE the step spec is loaded or any provider
    // session is opened. Declining work this machine was not configured to host
    // is not a failure of the work: the targeted release returns the order to
    // the hub's pickup window, where a differently-configured machine can take
    // it. `misroute` takes the same shape for the same reason.
    //
    // ONLY an order-NAMED workdir is checked. When the packet names none this
    // worker uses `<workRoot>/<workflow>/<run>/` — a directory owenloop ITSELF
    // created under the operator's own cache root — and denying that would deny
    // every agent order on a machine that declared any root at all.
    if (
      packet.workdir !== undefined &&
      !isWorkdirAllowed(packet.workdir, opts.allowedWorkdirRoots ?? [])
    ) {
      const roots = (opts.allowedWorkdirRoots ?? []).join(', ');
      opts.err(
        `owenloop work agent-run: step '${packet.step}' (${order}) names workdir '${packet.workdir}', ` +
          `which is outside every work root this machine declared (${roots}) — releasing for the pickup window`,
      );
      return releaseWith('workdir-denied', 'workdir-denied');
    }

    // EXISTENCE. The hub resolved `workdirFrom:` from an artifact VALUE, and a
    // value can outlive the directory it names: a cleanup step reclaims the
    // worktree, then a rejection re-arms an earlier step whose workdir was that
    // worktree (owenloop #301). Opening a session there fails inside the
    // harness with an error that never names the cwd, burns an attempt, and
    // leaves nothing in `routing alerts` naming the cause.
    //
    // RELEASED, not failed, BEFORE the step spec is loaded or any provider
    // session opens, through the same `releaseWith` the roots check above
    // uses — but with a reason that NAMES THE PATH. `releaseWith` hands the
    // reason to `lease.stop`, the lease loop forwards it as the release
    // request's `reason`, and the hub records it as an `unservable-release`
    // routing alert, so `owenloop routing alerts --workflow <wf>` shows the
    // vanished directory. Only an order-NAMED workdir is checked: the fallback
    // `<workRoot>/<workflow>/<run>/` is created by this worker on first use.
    if (packet.workdir !== undefined && !(opts.dirExists ?? isExistingDirectory)(packet.workdir)) {
      const missing = resolve(packet.workdir);
      opts.err(
        `owenloop work agent-run: step '${packet.step}' (${order}) names workdir '${missing}', ` +
          'which no longer exists on this machine — releasing for the pickup window',
      );
      return releaseWith(`step workdir no longer exists: ${missing}`, 'workdir-missing');
    }

    // The step spec. No bundle / no spec ⇒ we cannot brief anybody; release so
    // the order lapses back through the hub's pickup window.
    let material: NormalizedStepSpec | null;
    try {
      material = await opts.loadStep(packet, witnessedInputs);
    } catch (e) {
      opts.err(`owenloop work agent-run: loading the step spec for ${order} failed: ${errMsg(e)}`);
      material = null;
    }
    if (material === null) {
      opts.err(`owenloop work agent-run: no step spec for '${packet.step}' — releasing for the pickup window`);
      return releaseWith('no-template', 'no-template');
    }
    /** `material` is a `let`, so its null-narrowing does not survive into the
     *  closures below. This const carries the narrowing across. */
    const step: NormalizedStepSpec = material;

    // ---- HOST POLICY CREW ENFORCEMENT (verdict-02) ----
    // When running under a managed host policy snapshot, verify the order's
    // stamped crews intersect host allowedCrews (and shiftCrews when sealed),
    // and restrict crew roster resolution exclusively to permitted crews so a
    // compromised Hub cannot dispatch disallowed crews or smuggle foreign rosters.
    const hostPolicy = opts.hostPolicySnapshot?.policy;
    let effectiveResolveCrewRosters = opts.resolveCrewRosters;
    if (hostPolicy !== undefined) {
      const allowedCrews = hostPolicy.allowedCrews;
      const shiftCrews = hostPolicy.shiftCrews;
      if (allowedCrews !== undefined || shiftCrews !== undefined) {
        const stamped = packet.crews;
        if (!Array.isArray(stamped) || stamped.length === 0) {
          opts.err(
            `owenloop work agent-run: host policy refuses unstamped order ${order} (crews stamp is required on a managed host) — releasing`,
          );
          return releaseWith('crew-policy-denied', 'unstamped-order');
        }
        const permittedCrews = stamped.filter(
          (crew) =>
            (allowedCrews === undefined || allowedCrews.includes(crew)) &&
            (shiftCrews === undefined || shiftCrews.includes(crew)),
        );
        if (permittedCrews.length === 0) {
          opts.err(
            `owenloop work agent-run: host policy refuses order ${order}: stamped crews [${stamped.join(', ')}] do not intersect permitted host/shift crews — releasing`,
          );
          return releaseWith('crew-policy-denied', 'unresolvable-crew');
        }
        effectiveResolveCrewRosters = (crews) =>
          opts.resolveCrewRosters(crews.filter((c) => permittedCrews.includes(c)));
      }
    }

    // ---- ROUTING: select a roster candidate before resolving an adapter ----
    const hasRejectionFeedback = packet.owes.some((owed) => (owed.reasons?.length ?? 0) > 0);
    const priorCandidate =
      opts.candidateSelection?.policy !== undefined && opts.candidateSelection.policy !== 'first-available'
        ? prevTaskSession
        : null;
    const priorHasConsumedInputChange =
      priorCandidate !== null &&
      diffConsumedFingerprints(
        normalizeConsumedFingerprint(priorCandidate.consumedFingerprint),
        currentConsumedFingerprint,
      ).length > 0;
    const priorForStickiness =
      priorCandidate !== null &&
      priorCandidate.status !== 'dead' &&
      (hasRejectionFeedback || priorCandidate.status === 'interrupted' || priorHasConsumedInputChange) &&
      (priorCandidate.idleTimeoutCount ?? 0) < MAX_SESSION_IDLE_TIMEOUTS &&
      priorCandidate.token !== '' &&
      priorCandidate.cwd === recordCwd
        ? priorCandidate
        : null;
    const routing = resolveOrderRouting(
      packet,
      effectiveResolveCrewRosters,
      step.harness,
      opts.harnessAvailable,
      opts.candidateSelection !== undefined
        ? {
            config: opts.candidateSelection,
            ...(opts.readQuotaCache !== undefined ? { cache: opts.readQuotaCache() } : {}),
            ...(opts.poolForCandidate !== undefined ? { poolForCandidate: opts.poolForCandidate } : {}),
            now: opts.now(),
            ...(priorForStickiness !== null ? { preferredHarness: priorForStickiness.harness } : {}),
          }
        : undefined,
    );
    if (routing.kind === 'resolved' && routing.selectionReason !== undefined) {
      opts.err(`owenloop work agent-run: ${routing.selectionReason}`);
    }
    selectedPool =
      routing.kind === 'resolved'
        ? (opts.poolForCandidate?.({ harness: routing.harness, model: routing.model, effort: routing.effort }) ?? 'default')
        : 'default';
    await reportResolution(routing);
    if (routing.kind === 'refused') {
      if (routing.reason === 'harness-policy') {
        opts.err(
          `owenloop work agent-run: step '${packet.step}' declares harness '${routing.stepHarness ?? ''}', ` +
            `but its roster candidates offer [${(routing.offered ?? []).join(', ')}] — releasing`,
        );
        return releaseWith('incompatible-harness-policy', 'incompatible-harness-policy');
      }
      if (routing.reason === 'unstamped-order') {
		opts.err(packet.crews === undefined
			? `owenloop work agent-run: order ${order} was offered under capabilities [${routing.capabilities.join(', ')}] but carries NO crews stamp. This worker resolves crew rosters only from the hub's offer-time stamp; there is no fallback to the crews this shift was started with. The hub at ${opts.origin} must stamp crews on every capability-bearing order. Releasing.`
			: `owenloop work agent-run: order ${order} was offered under capabilities [${routing.capabilities.join(', ')}] but carries an unusable crews stamp (${JSON.stringify(packet.crews)}). Expected a non-empty array of non-empty crew names. This worker resolves crew rosters only from the hub's offer-time stamp; there is no fallback to the crews this shift was started with. The hub at ${opts.origin} must stamp crews on every capability-bearing order. Releasing.`);
		return releaseWith('unstamped-order', 'unstamped-order');
      }
      if (routing.reason === 'unresolvable-crew') {
		opts.err(
			`owenloop work agent-run: order ${order} is stamped with crews [${packet.crews!.join(', ')}], but crew '${routing.crew}' cannot be resolved on this machine: ${routing.detail}. Releasing.`,
		);
		return releaseWith('unresolvable-crew', 'unresolvable-crew');
      }
      opts.err(
        `owenloop work agent-run: no crew roster row for ${order} — the order's capabilities ` +
          `[${routing.capabilities.join(', ')}] match neither an exact row nor a bare name row in 'roster'. ` +
          `Add a candidate array for one of them and restart the shift. Releasing — this shift will not pick ` +
          `a model it was not told to use.`,
      );
      return releaseWith('unresolvable-capability', 'unresolvable-capability');
    }

    // ---- HOST POLICY CAPABILITY & HARNESS CEILING ENFORCEMENT (verdict-01) ----
    if (hostPolicy !== undefined) {
      if (
        routing.kind === 'unrouted' &&
        hostPolicy.allowedCapabilities !== undefined &&
        !hostPolicy.allowedCapabilities.includes('*')
      ) {
        opts.err(
          `owenloop work agent-run: host policy refuses capability-silent (unrouted) order ${order} under restricted allowedCapabilities — releasing`,
        );
        return releaseWith('capability-policy-denied', 'unresolvable-capability');
      }
    }

    const chosenHarnessId = routing.kind === 'resolved' ? routing.harness : undefined;
    const resolution = opts.resolveAdapter(chosenHarnessId, step.harness);
    adapterId = resolution.id;
    if (resolution.adapter === undefined) {
      const known = resolution.registered.length > 0 ? resolution.registered.join(', ') : '<none>';
      opts.err(`owenloop work agent-run: no adapter registered for harness '${resolution.id}' (registered: ${known}) — releasing`);
      return releaseWith('no-harness', 'no-harness');
    }
    if (hostPolicy?.allowedHarnesses !== undefined) {
      if (!Object.prototype.hasOwnProperty.call(hostPolicy.allowedHarnesses, resolution.id)) {
        opts.err(
          `owenloop work agent-run: host policy refuses harness '${resolution.id}' for ${order} (not in allowedHarnesses) — releasing`,
        );
        return releaseWith('incompatible-harness-policy', 'incompatible-harness-policy');
      }
      const harnessRule = hostPolicy.allowedHarnesses[resolution.id]!;
      const finalModel = routing.kind === 'resolved' ? routing.model : step.permissions.model;
      if (harnessRule.models !== '*') {
        if (finalModel === undefined || !harnessRule.models.includes(finalModel)) {
          opts.err(
            `owenloop work agent-run: host policy refuses model ${JSON.stringify(finalModel ?? null)} on harness '${resolution.id}' for ${order} — releasing`,
          );
          return releaseWith('incompatible-harness-policy', 'incompatible-harness-policy');
        }
      }
      const finalEffort = routing.kind === 'resolved' ? routing.effort : step.permissions.effort;
      if (finalEffort !== undefined) {
        const effRank = effortRank(finalEffort);
        const maxRank = effortRank(harnessRule.maxEffort);
        if (effRank === undefined || maxRank === undefined || effRank > maxRank) {
          opts.err(
            `owenloop work agent-run: host policy refuses effort '${finalEffort}' on harness '${resolution.id}' (maxEffort '${harnessRule.maxEffort}') for ${order} — releasing`,
          );
          return releaseWith('incompatible-harness-policy', 'incompatible-harness-policy');
        }
      }
    }
    adapter = resolution.adapter;
    /** The same object as `adapter`, but narrowed — the module-scope `adapter`
     *  stays `HarnessAdapter | undefined` for `teardown`/`stop`. */
    const active: HarnessAdapter = resolution.adapter;

    /** This firing's engine task. Built once, from the packet, and used for both
     *  the attempt count and the Phase 4 resume lookup so the two can never
     *  disagree about which history they are reading. */
    const task: SessionTaskRef = { workflow, step: packet.step, key: packet.key };
    attempt = opts.nextAttempt(task);

    const spec: BriefSpec = {
      workflow,
      run: runId,
      origin: opts.origin,
      account: opts.account,
      ...(opts.shiftId !== undefined ? { shiftId: opts.shiftId } : {}),
      ...(packet.modifier !== undefined ? { modifier: packet.modifier } : {}),
      ...(packet.escalated === true ? { escalated: true } : {}),
      owes: briefOwes(packet, step),
      // Only the adapter knows whether its own sandbox leaves this step a place
      // to write. `false`/absent render nothing, so a `false` here is silence,
      // not a claim that writing is permitted.
      deniesAllWrites: active.deniesAllWrites?.(step.permissions) === true,
    };
    const permissions = step.permissions;

    // Adapter-owned configuration is resolved once per worker life.  Passing
    // this object through every dispatch prevents a changing environment from
    // changing recovery policy midway through a claimed order.
    let recoveryPolicy: HarnessRecoveryPolicy | undefined;
    let recoveryConfigurationFailure: unknown;
    try {
      recoveryPolicy = active.recoveryPolicy?.();
    } catch (error) {
      recoveryConfigurationFailure = error;
    }

    // The live owed set is the only legitimate recovery target. `briefOwes`
    // preserves the legacy packet.outputs fallback for old hub projections.
    const recoveryPaths = (briefOwes(packet, step) ?? [])
      .map((owed) => owed.path)
      .filter((path) => path !== '');
    const recoveryConfigurationIsTerminal = isHarnessTurnError(recoveryConfigurationFailure);
    const recoveryEnabled =
      recoveryPaths.length === 1 &&
      (recoveryPolicy !== undefined || recoveryConfigurationIsTerminal);

    // A present-but-invalid adapter setting must stop before *any* provider
    // delivery, including multi-output orders that cannot use bounded recovery.
    // The one-output opt-in path turns that terminal configuration failure into
    // the same durable producer-side hold as other terminal failures below.
    if (recoveryConfigurationFailure !== undefined && !recoveryEnabled) {
      opts.err(`owenloop work agent-run: harness recovery configuration is invalid: ${errMsg(recoveryConfigurationFailure)}`);
      return releaseWith('invalid-harness-recovery-configuration', 'incompatible-harness-policy');
    }

    // Mandatory final-boundary preflight. Common checks run first, followed by
    // the selected adapter's exact capability check. In an eligible recovery
    // firing this is a terminal policy failure and must hold, not re-offer.
    const policyIssues = [
      ...preflightStepPermissions(permissions, undefined, active.effectivePermissionMode),
      ...active.preflight(permissions),
    ];
	if (policyIssues.length > 0 && recoveryEnabled) {
		opts.err('owenloop work agent-run: recovery harness failure category=permission-policy (details redacted)');
	} else {
		for (const issue of policyIssues) {
			opts.err(
				`owenloop work agent-run: harness policy refusal for ${order} on '${resolution.id}'` +
					`${issue.field !== undefined ? ` (${issue.field})` : ''}: ${issue.message}`,
			);
		}
	}
    let recoveryPreflightFailure: HarnessTurnError | undefined;
	if (policyIssues.length > 0) {
		recoveryPreflightFailure = new HarnessTurnError(
			'permission-policy',
			true,
			'the selected harness refused the configured permission policy',
		);
	}
    if (recoveryPreflightFailure !== undefined && !recoveryEnabled) {
      return releaseWith('incompatible-harness-policy', 'incompatible-harness-policy');
    }

    if (routing.kind === 'unrouted') {
      const authoredSettings: string[] = [];
      if (permissions.model !== undefined) authoredSettings.push(`model '${permissions.model}'`);
      if (permissions.effort !== undefined) authoredSettings.push(`effort '${permissions.effort}'`);
      const executionPolicy =
	authoredSettings.length === 0
	  ? 'no roster model or effort override and no authored step model or effort; it will choose its own default model'
	  : `no roster model or effort override; authored step ${authoredSettings.join(' and ')} remains in effect`;
      opts.err(
	`CAPABILITY-SILENT owenloop work agent-run: ${order} step '${packet.step}' declares no capabilities, so no crew roster row applies; ` +
	  `selected harness '${resolution.id}' receives ${executionPolicy} ` +
	  `(the exact runtime model id will be reported by the harness when available).`,
      );
    } else {
      opts.out(
        `owenloop work agent-run: ${order} resolved '${routing.capability}' (${routing.match} row) → ` +
          `${routing.harness}/${routing.model} at ${routing.effort}`,
      );
    }

    // ---- PHASE 4: resume or cold replay? -----------------------------------
    //
    // The delta first, because "is there anything new to say?" is one of the
    // resume preconditions. `renderRejection` reads `packet.owes[].reasons`
    // filtered to `at > prev.deliveredReasonAt` — the packet's `owes` IS the set
    // of paths being re-armed, so no extra path filter is needed here.
    const prev = opts.latestSession?.(task) ?? null;
    const dirExists = opts.dirExists ?? isExistingDirectory;
    const delta = renderRejection({
      packet,
      ...(prev?.deliveredReasonAt !== undefined ? { deliveredReasonAt: prev.deliveredReasonAt } : {}),
    });

    // EVERY condition must hold. Each is a separate reason, and each is a
    // documented cold-start case rather than an error:
    //   prev !== null                  first firing — there is no session to resume
    //   prev.token !== ''              the record predates its `started` event, so
    //                                  no provider token was ever minted
    //   prev.harness === resolution.id NEVER resume a session into a different
    //                                  vendor; the token means nothing there
    //   prev.status !== 'dead'         a session recorded dead is not resumable
    //   resumeTier !== 'replay'        the adapter says it has no resume at all
    //   prev.cwd === recordCwd         the resolved working directory moved, so the
    //                                  session is scoped to the wrong place
    //   dirExists(prev.cwd)            a reaped work dir invalidates the session
    //   delta.message !== ''           nothing new to say — a resume that says
    //                                  nothing spends a turn communicating nothing
    //
    // ON `prev.cwd === recordCwd` NOW THAT `prev` CAN ACTUALLY BE FOUND. An order
    // carrying an explicit `packet.workdir` names the same directory on every
    // firing, so this passes and the resume happens. An order with no `workdir`
    // falls back to `<workRoot>/<workflow>/<run>` (see `agent/workdir.ts`), which
    // moves with the run id — so this declines and the firing starts cold. That
    // is the guard doing its job, not a leftover: the previous session's files
    // genuinely are in a directory this firing is not working in.
    const prevConsumedFingerprint = normalizeConsumedFingerprint(prev?.consumedFingerprint);
    const consumedChanges = diffConsumedFingerprints(prevConsumedFingerprint, currentConsumedFingerprint);
    const upstreamContinuationMessage = formatConsumedInputContinuation(consumedChanges);
    const hasConsumedInputChange = consumedChanges.length > 0;
    const hasInterruptedSession = prev !== null && prev.status === 'interrupted';
    const resumable =
      prev !== null &&
      prev.token !== '' &&
      prev.harness === resolution.id &&
      prev.status !== 'dead' &&
      (prev.idleTimeoutCount ?? 0) < MAX_SESSION_IDLE_TIMEOUTS &&
      active.resumeTier !== 'replay' &&
      prev.cwd === recordCwd &&
      dirExists(prev.cwd) &&
      (delta.message !== '' || hasInterruptedSession || hasConsumedInputChange);
    const interruptedContinuationMessage =
      'Your previous turn ended before submitting the owed artifact(s). Call get_order to confirm the current assignment and owed paths, preserve completed work without repeating it, and submit your result (or call ask if blocked).';
    const deliverMessage =
      delta.message !== '' && upstreamContinuationMessage !== ''
        ? `${delta.message}\n\n${upstreamContinuationMessage}`
        : delta.message !== ''
          ? delta.message
          : upstreamContinuationMessage !== '' && hasInterruptedSession
            ? `${upstreamContinuationMessage}\n\n${interruptedContinuationMessage}`
            : upstreamContinuationMessage !== ''
              ? upstreamContinuationMessage
              : interruptedContinuationMessage;

    // The watermarks this firing's records carry. They START at the prior values
    // — never at the delta's / new order's — and advance only once delivery has
    // actually reached the agent (`markDelivered`, called after `deliver`/`start`
    // RESOLVES), or on cold start / hub-confirmed submission. Carrying the prior
    // values forward keeps a cold start with no new feedback from making
    // already-delivered reasons look undelivered, and keeps a failed resume
    // `deliver` from swallowing an upstream input update.
    deliveredReasonAt = prev?.deliveredReasonAt;
    recordedConsumedFingerprint = prevConsumedFingerprint;

    /**
     * Advance the watermarks to the newest reason and consumed input fingerprint
     * this firing carried.
     *
     * CALLED ONLY AFTER THE TURN'S DELIVERY RESOLVED. Persisting the advance
     * BEFORE the delivery is attempted permanently swallows the feedback: a
     * `deliver` that fails for a non-resume reason (transport/spawn failure), or
     * a process that dies mid-turn, would leave a record claiming the reasons
     * or upstream input updates were delivered by a session that never conveyed
     * them, and the next firing would filter every one of them out (`at > watermark`)
     * or see matching fingerprints and cold-start with a BARE brief.
     *
     * The `ResumeUnavailable` → cold-replay fallback stays correct because
     * `coldArgs()` re-renders from `prev?.deliveredReasonAt`, not from this
     * variable, and `coldStart()` sets `recordedConsumedFingerprint` to
     * `currentConsumedFingerprint`.
     */
    function markDelivered(): void {
      if (delta.deliveredReasonAt !== undefined) deliveredReasonAt = delta.deliveredReasonAt;
      recordedConsumedFingerprint = currentConsumedFingerprint;
    }

    const owenloopMcp = buildOwenloopMcp(spec);
    /**
     * The human approval channel for this session's escalated tool calls.
     *
     * Built HERE, not by an adapter, because only the worker knows which run the
     * session is serving — and the run is what the hub stamps the approval to.
     * Waiting inside a `canUseTool` callback is safe precisely because
     * `lease.run()` below is started and never awaited: its heartbeat timer is
     * independent of the harness process, so a blocked tool call cannot let this
     * claim be reaped out from under the question.
     */
    const approvals = createApprovalRequester({
      client: opts.hub,
      workflow: opts.workflow,
      run: opts.run,
	  onEvent: (e) => opts.out(
		recoveryEnabled
		  ? `owenloop work agent-run: recovery approval ${e.kind} (details redacted)`
		  : `owenloop work agent-run: approval ${e.kind} — ${e.text}`,
	  ),
    });
    // A resolved crew-roster candidate wins over the step's authored harness,
    // model, and effort. The harness was already selected above; these values
    // keep the established rule for the adapter start arguments.
    const resolvedModel =
      routing.kind === 'resolved'
        ? { model: routing.model, effort: routing.effort }
        : undefined;
    const prepareContinuation = active.prepareStreamContinuation?.bind(active);
    const deliverArgs: DeliverArgs = {
      cwd: recordCwd,
      owenloopMcp,
      permissions,
      approvals,
      ...(resolvedModel ?? {}),
      ...(recoveryEnabled && recoveryPolicy !== undefined ? { recoveryPolicy } : {}),
      ...(opts.acpIdleTimeoutMs !== undefined ? { acpIdleTimeoutMs: opts.acpIdleTimeoutMs } : {}),
      ...(witnessedInputs && prepareContinuation !== undefined && !recoveryEnabled
	? { streamRecoverySignal: nativeAdmissionAbort.signal } : {}),
    };
    const initialBrief = (): string => renderBrief(step.brief, spec);
    /** Built lazily: a cold start after a refused resume needs a FRESH one. */
    const coldArgs = (): StartArgs => ({
      // The replay brief is the ordinary brief PLUS a trailing rejection section,
      // capped at roughly 100k tokens. With no delta it is just the brief.
      brief: renderReplayBrief(initialBrief(), {
        packet,
        ...(prev?.deliveredReasonAt !== undefined
          ? { deliveredReasonAt: prev.deliveredReasonAt }
          : {}),
      }),
      cwd: recordCwd,
      owenloopMcp,
      permissions,
      approvals,
      ...(resolvedModel ?? {}),
      ...(recoveryEnabled && recoveryPolicy !== undefined ? { recoveryPolicy } : {}),
      ...(opts.acpIdleTimeoutMs !== undefined ? { acpIdleTimeoutMs: opts.acpIdleTimeoutMs } : {}),
      ...(deliverArgs.streamRecoverySignal === undefined ? {} : { streamRecoverySignal: deliverArgs.streamRecoverySignal }),
    });

    if (opts.hostExecutionGuard !== undefined) {
      let guardVerdict: { ok: true } | { ok: false; code: string; reason: string };
      try {
        guardVerdict = await opts.hostExecutionGuard(packet, 'pre-handoff', nativeAdmissionAbort.signal);
      } catch (guardError) {
        guardVerdict = {
          ok: false,
          code: 'FENCE_UNREACHABLE',
          reason: sanitizePortableHostText(errMsg(guardError)),
        };
      }
      if (signalled || leaseSettled) {
        return mapNoHold(settledLeaseOutcome ?? await leasePromise);
      }
      if (!guardVerdict.ok) {
        const sanitized = sanitizePortableHostText(guardVerdict.reason);
        opts.err(
          `owenloop work agent-run: host execution guard refused ${order} at pre-handoff (${guardVerdict.code}): ${sanitized}`,
        );
        return releaseWith(
          `ops-guard-refused: ${guardVerdict.code}: ${sanitized}`,
          'incompatible-harness-policy',
        );
      }
    }

    if (recoveryEnabled) {
      const recoveryPath = recoveryPaths[0]!;

      /**
       * The opt-in branch is intentionally self-contained.  The ordinary path
       * below is left untouched for adapters/workflows that do not opt in.
       */
      const runRecovery = async (): Promise<AgentRunOutcome> => {
				const exact = opts.latestRunSession?.(workflow, runId, packet.step) ?? null;
				const saved = exact?.recovery;
					recovery =
						saved !== undefined && saved.generation === runId
						? { ...saved }
						: {
								generation: runId,
								phase: 'primary',
								wakeUsed: false,
									coldRestartUsed: false,
								};
					let resolveRecoveryPersistenceFailure: (() => void) | undefined;
					const recoveryPersistenceFailed = new Promise<void>((resolve) => {
						resolveRecoveryPersistenceFailure = resolve;
					});
					let recoveryPersistenceSignalled = false;
					const failRecoveryPersistence = (error: unknown): void => {
						recoveryPersistenceFailure ??= error;
						if (recoveryPersistenceSignalled) return;
						recoveryPersistenceSignalled = true;
						resolveRecoveryPersistenceFailure?.();
					};
					reportRecoveryPersistenceFailure = failRecoveryPersistence;
					if (recoveryPersistenceFailure !== undefined) failRecoveryPersistence(recoveryPersistenceFailure);
					const sessionStoreFailed = async (): Promise<AgentRunOutcome> => {
						await teardown();
						return releaseWith('session-store-failed', 'session-store-failed');
					};
					// A saved phase may have dispatched in a prior worker even though this
					// process cannot distinguish that from a crash just after checkpointing.
					// Treat it as post-dispatch so a late hub outcome is still confirmed.
					let providerDispatchStarted = saved !== undefined && saved.generation === runId;

					const setFailure = (failure: unknown): void => {
					if (!isHarnessTurnError(failure)) return;
					recovery = {
						...recovery!,
						lastFailure: { category: failure.category, at: opts.now() },
					};
				};
					const checkpoint = (phase: RecoveryPhase, changes: Partial<RecoveryCheckpoint> = {}): boolean => {
						const nextRecovery: RecoveryCheckpoint = {
							...recovery!,
							...changes,
							phase,
							phaseStartedAt: opts.now(),
						};
						// A failure describes the phase that just settled. Starting a later
						// provider phase supersedes it so a clean wake/cold turn cannot leave
						// a stale primary timeout in the eventual hold question. The held
						// transition preserves the current phase's failure, when there is one.
						if (phase !== 'held') delete nextRecovery.lastFailure;
						recovery = nextRecovery;
						try {
							record('active'); // recovery rows are fsynced by the store.
							return true;
						} catch (error) {
							failRecoveryPersistence(error);
							return false;
						}
					};
					const recordRecovery = (status: SessionStatus): boolean => {
						try {
							record(status);
							return true;
						} catch (error) {
							failRecoveryPersistence(error);
							return false;
						}
					};
				const stopCurrent = async (): Promise<void> => {
					if (sessionRef === undefined) return;
					const ref = sessionRef;
					sessionRef = undefined;
					await stopRecoverySession(ref);
				};

				type PhaseResult = { failure?: unknown } | { outcome: AgentRunOutcome };
					const finishLeaseOutcome = async (outcome: LeaseOutcome): Promise<AgentRunOutcome> => {
						if (outcome === 'completed') {
							recordedConsumedFingerprint = currentConsumedFingerprint;
							if (!recordRecovery('submitted')) {
								opts.err('owenloop work agent-run: could not persist the submitted recovery diagnostic (hub outcome remains authoritative)');
							}
							await stopCurrent();
							return 'submitted';
						}
						if (!recordRecovery('dead')) {
							opts.err('owenloop work agent-run: could not persist the dead recovery diagnostic (lease outcome remains authoritative)');
						}
						const mapped = signalled ? 'killed' : mapLeaseDuringTurn(outcome);
						await stopCurrent();
						return mapped;
					};
					const finishConfirmedOutcome = async (
						outcome: 'submitted' | 'lease-lost',
					): Promise<AgentRunOutcome> => {
						if (outcome === 'submitted') {
							lease.stop('submitted', { release: false });
							await leasePromise;
							recordedConsumedFingerprint = currentConsumedFingerprint;
							if (!recordRecovery('submitted')) {
								opts.err('owenloop work agent-run: could not persist the submitted recovery diagnostic (hub outcome remains authoritative)');
							}
							await stopCurrent();
							return 'submitted';
						}
						lease.stop('lease-lost', { release: false });
						await leasePromise;
						if (!recordRecovery('dead')) {
							opts.err('owenloop work agent-run: could not persist the dead recovery diagnostic (claim loss remains authoritative)');
						}
						await stopCurrent();
						return 'lease-lost';
					};
					const confirmPhase = async (): Promise<'continue' | AgentRunOutcome> => {
						if (settledLeaseOutcome !== undefined) return finishLeaseOutcome(settledLeaseOutcome);
						const confirmed = await confirmWhileHeld(leasePromise!);
						if (confirmed.t === 'lease') return finishLeaseOutcome(confirmed.o);
						if (confirmed.v !== 'no-submit') return finishConfirmedOutcome(confirmed.v);
						return 'continue';
					};
					const sessionStoreFailedAfterDispatch = async (): Promise<AgentRunOutcome> => {
						// Give the hub authority before cleanup: a hung provider stop can neither
						// hide a submit nor delay recognition that the claim is already gone.
						const confirmed = await confirmPhase();
						if (confirmed !== 'continue') return confirmed;
						await stopCurrent();
						return releaseWith('session-store-failed', 'session-store-failed');
					};
					const persistenceFailureOutcome = (): Promise<AgentRunOutcome> =>
						providerDispatchStarted ? sessionStoreFailedAfterDispatch() : sessionStoreFailed();

					const dispatch = async (
					phase: RecoveryPhase,
						changes: Partial<RecoveryCheckpoint>,
						perform: () => Promise<void>,
					): Promise<PhaseResult> => {
						if (!checkpoint(phase, changes)) {
							return { outcome: await persistenceFailureOutcome() };
						}
						// Give the independently running lease one event-loop turn to publish an
						// outcome that landed after the prior confirm. There is no await between
						// this check and perform(), making the provider-dispatch boundary atomic
						// with respect to this worker.
						const beforeDispatch = await Promise.race([
							leasePromise!.then((outcome) => ({ t: 'lease' as const, outcome })),
							opts.sleep(0).then(() => ({ t: 'continue' as const })),
						]);
						if (beforeDispatch.t === 'lease') {
							return { outcome: await finishLeaseOutcome(beforeDispatch.outcome) };
						}
						if (signalled || leaseSettled) {
							const outcome = settledLeaseOutcome ?? await leasePromise!;
							return { outcome: await finishLeaseOutcome(outcome) };
						}
						if (activePersistenceFailure !== undefined || recoveryPersistenceFailure !== undefined) {
							return { outcome: await sessionStoreFailedAfterDispatch() };
						}
						providerDispatchStarted = true;
						const turn = perform().then(
						() => ({ t: 'turn' as const }),
						(failure: unknown) => ({ t: 'turn' as const, failure }),
					);
						const raced = await Promise.race([
							turn,
							leasePromise!.then((o) => ({ t: 'lease' as const, o })),
							recoveryPersistenceFailed.then(() => ({ t: 'persistence' as const })),
						]);
						if (raced.t === 'persistence') {
							return { outcome: await sessionStoreFailedAfterDispatch() };
						}
						if (raced.t === 'lease') {
							return { outcome: await finishLeaseOutcome(raced.o) };
					}
						if (activePersistenceFailure !== undefined || recoveryPersistenceFailure !== undefined) {
							return { outcome: await sessionStoreFailedAfterDispatch() };
					}
					const failure = 'failure' in raced ? raced.failure : undefined;
					if (failure !== undefined) {
						setFailure(failure);
						if (isHarnessTurnError(failure)) {
							opts.err(`owenloop work agent-run: recovery harness failure category=${failure.category}`);
						}
					}
						if (!recordRecovery('turn-ended')) return { outcome: await sessionStoreFailedAfterDispatch() };
					const confirmed = await confirmPhase();
					if (confirmed !== 'continue') return { outcome: confirmed };
					return failure === undefined ? {} : { failure };
				};

					const askHeld = async (heldAfter: RecoveryPhase | NonNullable<RecoveryCheckpoint['lastFailure']>['category']): Promise<AgentRunOutcome> => {
							const facts = recovery!;
					const question = `Harness recovery held ${recoveryPath} after ${heldAfter}; a human decision is required.`;
					const context = JSON.stringify({
						generation: facts.generation,
						phase: facts.phase,
						wakeUsed: facts.wakeUsed,
						coldRestartUsed: facts.coldRestartUsed,
						...(facts.lastFailure !== undefined ? { lastFailure: facts.lastFailure } : {}),
						...(facts.lastActivityAt !== undefined ? { lastActivityAt: facts.lastActivityAt } : {}),
						...(facts.deadlineAt !== undefined ? { deadlineAt: facts.deadlineAt } : {}),
					});
					// A transport error is ambiguous. Check the hub before one safe ask
					// retry; neither path can construct a fourth provider dispatch.
					for (let attemptAsk = 0; attemptAsk < 2; attemptAsk += 1) {
						try {
							const asked = await hub.ask({ workflow, run: runId, path: recoveryPath, question, context });
								if (asked.ok === true && asked.closed === true) {
									if (!recordRecovery('turn-ended')) {
										opts.err('owenloop work agent-run: could not persist the held recovery diagnostic (accepted ask remains authoritative)');
									}
									lease.stop('recovery-held', { release: false });
									await leasePromise;
									return 'held';
								}
								if (asked.ok !== true) {
									opts.err('owenloop work agent-run: recovery ask was refused (details redacted)');
									if (asked.closed === true) {
										if (!recordRecovery('dead')) {
											opts.err('owenloop work agent-run: could not persist the dead recovery diagnostic (closed ask refusal remains authoritative)');
										}
									lease.stop('recovery-ask-refused', { release: false });
										await leasePromise;
										return 'no-submit';
									}
								if (!recordRecovery('dead')) return sessionStoreFailed();
								return releaseWith('recovery-ask-refused', 'no-submit');
								}
								// `ask` is contractually closing. A success envelope that does not
								// close is transport-ambiguous, so use the same authoritative
								// outcome check/retry path as a thrown request below.
									throw new Error('recovery ask was accepted without closing the run');
								} catch {
								try {
									const current = await hub.getOrder({ workflow, run: runId, holder: opts.holder });
								if (current.lease.outcome !== undefined) {
									recordedConsumedFingerprint = currentConsumedFingerprint;
									if (!recordRecovery('submitted')) {
										opts.err('owenloop work agent-run: could not persist the submitted recovery diagnostic (hub outcome remains authoritative)');
									}
								lease.stop('submitted', { release: false });
									await leasePromise;
									return 'submitted';
								}
								if (current.lease.claimed === false) {
									if (!recordRecovery('dead')) {
										opts.err('owenloop work agent-run: could not persist the dead recovery diagnostic (claim loss remains authoritative)');
									}
									lease.stop('lease-lost', { release: false });
									await leasePromise;
									return 'lease-lost';
								}
							} catch {
								// The second ask is still the only recoverable transport action.
							}
							if (attemptAsk === 1) {
									opts.err('owenloop work agent-run: recovery ask failed (details redacted)');
								if (!recordRecovery('dead')) return sessionStoreFailed();
								return releaseWith('recovery-ask-failed', 'hub-unreachable');
							}
						}
					}
						return 'hub-unreachable';
					};
					const hold = async (failure?: unknown): Promise<AgentRunOutcome> => {
							if (failure !== undefined) setFailure(failure);
							const heldAfter = recovery!.lastFailure?.category ?? (
								recovery!.phase !== 'held'
									? recovery!.phase
									: recovery!.coldRestartUsed
										? 'cold-restart'
										: recovery!.wakeUsed
											? 'wake'
											: 'primary'
							);
							// Persist the terminal transition before stopping a query or attempting
							// an ask. A process death can underspend recovery, never repeat it.
							if (!checkpoint('held')) return persistenceFailureOutcome();
							await stopCurrent();
							return askHeld(heldAfter);
						};
					const prepareColdRestart = (): boolean =>
						checkpoint('cold-restart', { wakeUsed: true, coldRestartUsed: true });

					if (recoveryConfigurationFailure !== undefined) {
						return hold(recoveryConfigurationFailure);
					}
					if (recoveryPreflightFailure !== undefined) return hold(recoveryPreflightFailure);

				// A re-dispatch of this concrete run consumes the checkpointed phase;
				// it never repeats a provider call that was already prepared durably.
					let next: RecoveryPhase = 'primary';
					if (saved?.generation === runId) {
						const terminal = saved.lastFailure !== undefined &&
							['authentication', 'permission-policy', 'model-unavailable', 'configuration'].includes(saved.lastFailure.category);
						next = terminal || saved.phase === 'held' || saved.coldRestartUsed || saved.phase === 'cold-restart'
							? 'held'
							: saved.wakeUsed || saved.phase === 'wake'
								? 'cold-restart'
								: 'wake';
					if (next === 'wake' && exact !== null && exact.token !== '') {
						sessionRef = { harness: exact!.harness, token: exact!.token };
						createdAt = exact!.createdAt;
					}
				}

					if (next === 'primary') {
					activePersistenceFailure = undefined;
					const primary = await dispatch('primary', {}, async () => {
						if (resumable && prev !== null) {
							sessionRef = { harness: prev.harness, token: prev.token };
							createdAt = prev.createdAt;
							await active.deliver(
								sessionRef,
								deliverMessage,
								deliverArgs,
								onEvent,
							);
							markDelivered();
							return;
						}
						recordedConsumedFingerprint = currentConsumedFingerprint;
						const ref = await active.start(coldArgs(), onEvent);
						sessionRef = ref;
						markDelivered();
					});
						if ('outcome' in primary) return primary.outcome;
						if (isHarnessTurnError(primary.failure) && primary.failure.terminal) {
							return hold();
					}
					// A primary resume that no longer exists has no live native session to wake.
					next = isResumeUnavailable(primary.failure) ? 'cold-restart' : 'wake';
				}

				if (next === 'wake') {
					if (sessionRef === undefined && exact?.token !== undefined && exact.token !== '') {
						sessionRef = { harness: exact.harness, token: exact.token };
						createdAt = exact.createdAt;
					}
					if (sessionRef === undefined) {
						next = 'cold-restart';
					} else {
						const wake = await dispatch('wake', { wakeUsed: true }, async () => {
							await active.deliver(sessionRef!, renderRecoveryWake(recoveryPath, recovery!), deliverArgs, onEvent);
						});
							if ('outcome' in wake) return wake.outcome;
							if (isHarnessTurnError(wake.failure) && wake.failure.terminal) {
								return hold();
						}
						next = 'cold-restart';
					}
				}

					if (next === 'cold-restart') {
						// This includes the ResumeUnavailable skip. Both the skipped wake
						// and the cold dispatch are durably consumed before any stop await.
							if (!prepareColdRestart()) return persistenceFailureOutcome();
						await stopCurrent();
						createdAt = 0;
						const cold = await dispatch('cold-restart', { wakeUsed: true, coldRestartUsed: true }, async () => {
						activePersistenceFailure = undefined;
						recordedConsumedFingerprint = currentConsumedFingerprint;
						const base = renderReplayBrief(initialBrief(), {
							packet,
							...(prev?.deliveredReasonAt !== undefined ? { deliveredReasonAt: prev.deliveredReasonAt } : {}),
						});
						const ref = await active.start(
							{ ...coldArgs(), brief: `${base}\n\n---\n\n${renderColdRecoveryAppendix(recovery!)}` },
							onEvent,
						);
						sessionRef = ref;
						markDelivered();
					});
						if ('outcome' in cold) return cold.outcome;
						if (isHarnessTurnError(cold.failure) && cold.failure.terminal) {
							return hold();
					}
				}
					return hold();
      };
      return runRecovery();
    }

    const path = resumable ? 'resume' : delta.message !== '' ? 'cold replay' : 'cold start';
    opts.out(
      `owenloop work agent-run: hosting ${order} (step '${packet.step}', harness '${resolution.id}', attempt ${attempt}, ${path})`,
    );

    type TurnResult = { t: 'turn'; failure?: unknown; persistenceFailure?: unknown };

    /** Cold-start this firing. Shared by the ordinary path and the fallback. */
    async function coldStart(): Promise<TurnResult> {
      activePersistenceFailure = undefined;
      sessionIdleTimeoutCount = 0;
      recordedConsumedFingerprint = currentConsumedFingerprint;
      try {
        const ref = await active.start(coldArgs(), onEvent);
        sessionRef = ref;
        // The replay brief carried the reasons, and the turn it opened has now
        // ended — only here is the watermark honest. (The `active` row written
        // from the `started` event fires INSIDE this call and therefore still
        // carries the prior watermark, which is the safe direction: a crash
        // between the two re-delivers rather than swallows.)
        markDelivered();
        return { t: 'turn' };
      } catch (e: unknown) {
	if (activePersistenceFailure !== undefined) {
	  await teardown();
	  return { t: 'turn', persistenceFailure: activePersistenceFailure };
	}
        return { t: 'turn', failure: e };
      }
    }

    /**
     * One turn, by whichever path the decision above picked. NEVER rejects: both
     * settle shapes are folded into one 'turn' result on purpose (the closed
     * contract question — see this file's header).
     */
    async function chooseTurn(): Promise<TurnResult> {
      if (!resumable || prev === null) return coldStart();

      // Resume keeps the PRIOR token, so the store shows two rows for the same
      // `(workflow, run, step)` with the same token and successive attempts —
      // which is how "same session" is observable at all. `deliver` never emits
      // `started`, so the record has to be written here rather than from the
      // event, and `createdAt` is the SESSION's birth, not this attempt's.
      sessionRef = { harness: prev.harness, token: prev.token };
      createdAt = prev.createdAt;
      sessionIdleTimeoutCount = prev.idleTimeoutCount ?? 0;
      opts.err(
        delta.count > 0
          ? `owenloop work agent-run: resuming session ${prev.token} for ${order} with ${delta.count} new rejection reason${delta.count === 1 ? '' : 's'}${hasConsumedInputChange ? ` and ${consumedChanges.length} upstream input update${consumedChanges.length === 1 ? '' : 's'}` : ''} (no brief re-sent)`
          : hasConsumedInputChange
            ? `owenloop work agent-run: resuming session ${prev.token} for ${order} after ${consumedChanges.length} upstream input update${consumedChanges.length === 1 ? '' : 's'} (no brief re-sent)`
            : `owenloop work agent-run: resuming interrupted session ${prev.token} for ${order} with continuation prompt (no brief re-sent)`,
      );
      // Deliberately written with the PRIOR watermark: nothing has been delivered
      // yet, and this row is what the next firing reads if this turn never
      // completes. See `markDelivered`. This durable write is also the resume
      // delivery gate; failure stops the old provider session without delivery.
      try {
	record('active');
      } catch (error) {
	await teardown();
	return { t: 'turn', persistenceFailure: error };
      }

      try {
        await active.deliver(sessionRef, deliverMessage, deliverArgs, onEvent);
        markDelivered();
        return { t: 'turn' };
      } catch (e: unknown) {
        if (!isResumeUnavailable(e)) return { t: 'turn', failure: e };
        // The provider forgot the session. The order is still leased, so falling
        // back HERE costs one cold start; handing it back would cost a whole
        // re-offer cycle to rediscover the same fact.
        opts.err(
          `owenloop work agent-run: resume of session ${prev.token} was refused (${errMsg(e)}) — falling back to a cold replay in this same firing`,
        );
        // Forget the dead session so the `started` event mints a new record with
        // a NEW token and its own createdAt, and so teardown does not try to stop
        // a session the provider has already lost.
        sessionRef = undefined;
        createdAt = 0;
        return coldStart();
      }
    }

    const activeLease = leasePromise;
    const signal = nativeAdmissionAbort.signal;
    const resumeMessage = 'The provider connection dropped. Use get_order to confirm the current assignment, then continue in this session. Preserve completed work and avoid repeating any completed action.';
    const noSubmitNudgeMessage = 'Your previous turn ended without submitting the owed artifact(s) to the hub. Do not repeat completed work; call the `submit` MCP tool now with your final artifact (or call `ask` if you are blocked).';
    const maxNoSubmitNudges = Math.max(0, Math.floor(opts.noSubmitNudges ?? 0));
    let noSubmitNudgesUsed = 0;

    async function continueSession(resume: PreparedStreamContinuation): Promise<TurnResult> {
      try {
	signal.throwIfAborted();
	progressPhase = 'waiting_model';
	progressDetail = undefined;
	lastProgressActivityAt = opts.now();
	await resume(resumeMessage, onEvent);
	markDelivered();
	return { t: 'turn' };
      } catch (failure) {
	return { t: 'turn', failure };
      }
    }

    async function nudgeNoSubmit(ref: HarnessSessionRef): Promise<TurnResult> {
      try {
	record('active');
      } catch (persistenceFailure) {
	return { t: 'turn', persistenceFailure };
      }
      try {
	signal.throwIfAborted();
	progressPhase = 'waiting_model';
	progressDetail = undefined;
	lastProgressActivityAt = opts.now();
	await active.deliver(ref, noSubmitNudgeMessage, deliverArgs, onEvent);
	markDelivered();
	return { t: 'turn' };
      } catch (failure) {
	return { t: 'turn', failure };
      }
    }

    let turnDone = chooseTurn();
    let disconnectDelay = 500;
    let anyIdleTimeoutThisRun = false;
    let lastTurnFailure: unknown;
    let lastTurnBrokenByIdleTimeout = false;
    let confirmed: Awaited<ReturnType<typeof confirmWhileHeld>>;
    for (;;) {
      lastTurnFailure = undefined;
      lastTurnBrokenByIdleTimeout = false;
      const raced = await raceHeld(turnDone, activeLease);

      if (raced.t === 'lease') {
	await teardown();
	if (raced.o === 'completed') {
	  opts.out(`owenloop work agent-run: ${order} completed mid-turn (the hub reported an outcome)`);
	  if (!anyIdleTimeoutThisRun) sessionIdleTimeoutCount = 0;
	  recordedConsumedFingerprint = currentConsumedFingerprint;
	  record('submitted');
	  return 'submitted';
	}
	record('dead');
	if (signalled) {
	  opts.err(`owenloop work agent-run: signalled mid-turn — tore the session down, released ${order}`);
	  return 'killed';
	}
	opts.err(`owenloop work agent-run: lease ${raced.o} mid-turn — tore the session down, no outcome observed`);
	return mapLeaseDuringTurn(raced.o);
      }

      if (raced.persistenceFailure !== undefined) {
	opts.err(
	`owenloop work agent-run: durable active-session persistence failed before provider delivery for ${order}: ` +
	`${errMsg(raced.persistenceFailure)} — releasing`,
	);
	await teardown();
	return releaseWith('session-store-failed', 'session-store-failed');
      }

      // TURN END — NOT task end. Log the failure shape for humans, then confirm.
      flushProgressDelta();
      lastTurnFailure = raced.failure;
      let brokenByIdleTimeout = false;
      if (raced.failure !== undefined) {
	const failureMessage = errMsg(raced.failure);
	rememberHarnessFailure(failureMessage);
	if (isHarnessTurnError(raced.failure) && raced.failure.category === 'idle-timeout') {
	  anyIdleTimeoutThisRun = true;
	  sessionIdleTimeoutCount += 1;
	  if (sessionIdleTimeoutCount >= MAX_SESSION_IDLE_TIMEOUTS) {
	    brokenByIdleTimeout = true;
	    opts.err(
	      `owenloop work agent-run: session ${sessionRef?.token ?? '<none>'} hit ${sessionIdleTimeoutCount} consecutive idle-timeout failure(s) — marking session dead to break sticky resume`,
	    );
	  }
	}
	if (
	  adapterId !== '' &&
	  ((isHarnessTurnError(raced.failure) && raced.failure.category === 'authentication') ||
	    isAuthError(failureMessage))
	) {
	  opts.recordQuotaAuthError?.(adapterId, failureMessage);
	} else if (adapterId !== '' && isQuotaOrRateLimitError(failureMessage)) {
	  opts.recordQuotaCooldown?.(adapterId, selectedPool, failureMessage);
	}
	const why = isResumeUnavailable(raced.failure)
	  ? `the harness could not resume the session (${failureMessage})`
	  : failureMessage;
	opts.err(`owenloop work agent-run: the turn failed (${why}) — confirming with the hub before deciding anything`);
      }
      lastTurnBrokenByIdleTimeout = brokenByIdleTimeout;
      record(brokenByIdleTimeout ? 'dead' : 'turn-ended');

      confirmed = await confirmWhileHeld(activeLease);
      if (
	confirmed.t === 'confirm' &&
	confirmed.v === 'no-submit' &&
	raced.failure === undefined &&
	harnessFailures.length === 0 &&
	noSubmitNudgesUsed < maxNoSubmitNudges &&
	sessionRef !== undefined &&
	active.resumeTier !== 'replay' &&
	!signal.aborted
      ) {
	noSubmitNudgesUsed += 1;
	opts.err(
	  `owenloop work agent-run: turn ended without submitting ${order} — sending same-session submit nudge (${noSubmitNudgesUsed}/${maxNoSubmitNudges})`,
	);
	turnDone = nudgeNoSubmit(sessionRef);
	continue;
      }
      if (confirmed.t === 'confirm' && confirmed.v === 'no-submit'
	&& raced.failure instanceof HarnessStreamDisconnectedError
	&& deliverArgs.streamRecoverySignal !== undefined && sessionRef !== undefined
	&& heldWitness !== undefined && observeNative !== undefined && prepareContinuation !== undefined) {
	const ref = sessionRef;
	const witness = heldWitness;
	let wait = disconnectDelay;
	let resume: PreparedStreamContinuation | undefined;
	while (!signal.aborted) {
	  opts.err('owenloop work agent-run: provider stream disconnected for ' + order
	    + '; checking the same held assignment again in ' + String(wait) + 'ms');
	  try { await opts.sleep(wait, signal); }
	  catch (error) { if (!signal.aborted) throw error; }
	  if (signal.aborted) break;

	  // The adapter may need to read history. Complete that read before
	  // collecting the confirmation and short-lived proof for this dispatch.
	  if (resume === undefined) {
	    try { resume = await prepareContinuation(ref, signal); }
	    catch {
	      if (!signal.aborted) {
		opts.err('owenloop work agent-run: original provider session could not be prepared for continuation');
		confirmed = await confirmWhileHeld(activeLease, 0);
	      }
	      break;
	    }
	    if (signal.aborted) break;
	    try { record('active'); }
	    catch (error) {
	      opts.err(`owenloop work agent-run: could not persist the active session before continuation: ${errMsg(error)}`);
	      await teardown();
	      return releaseWith('session-store-failed', 'session-store-failed');
	    }
	  }
	  if (signal.aborted) break;
	  confirmed = await confirmWhileHeld(activeLease, 0);
	  if (confirmed.t !== 'confirm' || confirmed.v !== 'no-submit') break;
	  let fresh: TrustedInputAdmission;
	  try { fresh = await observeNative(privateOrder, signal); }
	  catch { fresh = { ok: false, reason: 'reference-v2-unavailable' }; }
	  if (signal.aborted) break;
	  if (!fresh.ok && (fresh.retryableTransport || fresh.retryableObservation)) {
	    disconnectDelay = Math.min(30_000, disconnectDelay * 2);
	    wait = Math.min(2_147_483_647, Math.max(disconnectDelay, fresh.retryAfterMs ?? 0));
	    continue;
	  }
	  if (!fresh.ok || fresh.expiresAt <= opts.now()
	    || fresh.packetDigest !== witness.packetDigest || fresh.witnessDigest !== witness.witnessDigest) {
	    opts.err('owenloop work agent-run: same-session continuation refused because the trusted order could not be reconfirmed');
	    await teardown();
	    record('dead');
	    return releaseWith('unverified-consumed', 'unverified-consumed');
	  }
	  turnDone = continueSession(resume);
	  disconnectDelay = Math.min(30_000, disconnectDelay * 2);
	  break;
	}
	if (signal.aborted) confirmed = { t: 'lease', o: await activeLease };
	else if (resume !== undefined && confirmed.t === 'confirm' && confirmed.v === 'no-submit') continue;
      }
      break;
    }

    await teardown();

    if (confirmed.t === 'lease') {
      if (confirmed.o === 'completed') {
        if (!anyIdleTimeoutThisRun) sessionIdleTimeoutCount = 0;
        recordedConsumedFingerprint = currentConsumedFingerprint;
        record('submitted');
        opts.out(`owenloop work agent-run: ${order} submitted (the lease loop observed the hub outcome)`);
        return 'submitted';
      }
      record('dead');
      if (signalled) return 'killed';
      return mapLeaseDuringTurn(confirmed.o);
    }

    switch (confirmed.v) {
      case 'submitted':
        if (!anyIdleTimeoutThisRun) sessionIdleTimeoutCount = 0;
        recordedConsumedFingerprint = currentConsumedFingerprint;
        record('submitted');
        opts.out(`owenloop work agent-run: ${order} submitted (confirmed by the hub) — stopping without release`);
        // The run has CLOSED. Releasing after a close is a confusing no-op that
        // races nothing useful, so stop the lease without one.
        lease.stop('submitted', { release: false });
        await leasePromise;
        return 'submitted';
      case 'lease-lost':
        record('dead');
        opts.err(`owenloop work agent-run: the claim on ${order} is gone and no outcome was reported — not releasing`);
        lease.stop('lease-lost', { release: false });
        await leasePromise;
        return 'lease-lost';
      case 'no-submit': {
        const preserveSession =
          routing.kind !== 'unrouted' &&
          sessionRef !== undefined &&
          sessionRef.token !== '' &&
          active.resumeTier !== 'replay' &&
          !lastTurnBrokenByIdleTimeout &&
          !isResumeUnavailable(lastTurnFailure) &&
          !(isHarnessTurnError(lastTurnFailure) && lastTurnFailure.terminal) &&
          !(lastTurnFailure !== undefined && isAuthError(errMsg(lastTurnFailure))) &&
          !harnessFailures.some(isAuthError);
        record(preserveSession ? 'interrupted' : 'dead');
	if (routing.kind === 'unrouted') {
	  const model = runtimeModel ?? 'model id not reported by the harness';
	  const failure = harnessFailureTail() ?? 'no specific harness failure was reported';
	  opts.err(
	    `CAPABILITY-SILENT owenloop work agent-run: ${order} step '${packet.step}' on harness '${resolution.id}' ` +
	      `reported runtime model ${model}; harness failure context: ${failure}; no submit reached the hub within the confirm grace — releasing for re-offer.`,
	  );
	  return releaseWith(formatNoSubmitReleaseReason('capability-silent-no-submit'), 'no-submit');
	}
        {
          const failure = harnessFailureTail();
          opts.err(
            failure !== undefined
              ? `owenloop work agent-run: the turn ended and no submit reached the hub within the confirm grace (harness failure context: ${failure}) — releasing ${order} for re-offer`
              : `owenloop work agent-run: the turn ended and no submit reached the hub within the confirm grace — releasing ${order} for re-offer`,
          );
        }
        // Release so the hub re-offers immediately instead of waiting out the
        // claim TTL. This is the ONLY path that releases on a turn end.
        return releaseWith(formatNoSubmitReleaseReason('no-submit'), 'no-submit');
      }
    }
  }

  function stop(reason?: string): void {
    if (signalled) return;
    signalled = true;
    nativeAdmissionAbort.abort();
    void teardown();
    lease.stop(reason ?? 'signal'); // release:true — hand the killed order back
  }

  return { run, stop };
}
