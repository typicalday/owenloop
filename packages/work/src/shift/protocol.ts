/**
 * Local JSON-lines protocol for the foreground shift daemon.
 *
 * The protocol is deliberately small: one request per Unix-socket connection,
 * one response line, then the connection closes. The hub remains the owner of
 * workflow state; this protocol only carries local dispatch observations and
 * attendance commands between the CLI and one daemon process.
 */

import type { HostFault } from './host-preflight.ts';

export const SHIFT_SOCKET_NAME = 'shift.sock';
export const DEFAULT_NEXT_WAIT_MS = 90_000;
export const MAX_REQUEST_LINE_BYTES = 64 * 1024;
/**
 * The server measures each response's serialized UTF-8 byte length against this
 * ceiling and retains FIFO events that do not fit. A single event whose fields
 * exceed the ceiling is rendered with an explicit truncation marker.
 */
export const MAX_RESPONSE_LINE_BYTES = 512 * 1024;
export const RESPONSE_TRUNCATION_MARKER = '[truncated]';
export const MAX_EVENT_QUEUE = 1_000;
export const OVERLAP_ERROR = 'whats_next is already parked — one park at a time (cancel it or wait for it to return)';
export const NO_DAEMON_SUFFIX = ' — start one with: owenloop shift start <crew…>';

export type ShiftRequest =
  | { op: 'next'; wait_ms: number; workflow?: string }
  | { op: 'status' }
  | { op: 'clock_in'; serve_crews: string[]; name: string }
  | { op: 'add_crews'; crews: string[] }
  | { op: 'remove_crews'; crews: string[] }
  | {
      op: 'reconfigure';
      revision: number;
      crews: string[];
      scopes?: string[];
      maxConcurrentAgents?: number;
      dispatchCap?: number;
      controlToken?: string;
    }
  | { op: 'drain'; revision?: number; controlToken?: string }
  | { op: 'end'; controlToken?: string };

export interface DispatchedEvent {
  type: 'dispatched';
  workflow: string;
  run: string;
  step: string;
  kind: 'exec' | 'agent-run';
  pid: number;
}

export interface ReapedEvent {
  type: 'reaped';
  workflow: string;
  run: string;
  step?: string;
  kind: 'exec' | 'agent-run';
  pid: number;
}

export interface FailedEvent {
  type: 'failed';
  workflow: string;
  run: string;
  step: string;
  kind: 'exec' | 'agent-run';
  harness?: string;
  executable?: string;
  exitStatus?: number | null;
  signal?: NodeJS.Signals | null;
  message: string;
}

/** Reserved for a future local representation of a pending hub gate. */
export interface GateEvent {
  type: 'gate';
  workflow?: string;
  run?: string;
  name?: string;
  question?: string;
}

export interface EndedEvent {
  type: 'ended';
}

/**
 * The shift announced its identity and started serving. The FIRST record a
 * shift writes, so a reader can place every later record on the same machine
 * without external context. `shift` and `shiftId` are not repeated here: they
 * are on the envelope of this and every other record.
 *
 * FILE-ONLY. Written to `shift.log` and never delivered over the socket. An
 * idle `owenloop shift next` must BLOCK until there is work to report, and a
 * startup record sitting in the FIFO would satisfy the first `next` after every
 * start. A socket client needs none of this — it knows which shift it reached
 * because it connected to that shift's socket, and `op: 'status'` answers name,
 * crews, and cap on demand.
 */
export interface ParkedEvent {
  type: 'parked';
  origin: string;
  cap: number;
  serveCrews: string[];
  serveScopes?: string[];
  hostname: string;
  cwd: string;
}

/**
 * No local capacity, so the `whats_next` SWEEP was deferred. Explains a shift
 * that is running nothing new while work remains outstanding.
 *
 * NOT "the hub was not polled" — `opts.hub.wake(cursor)` runs every tick
 * regardless of local capacity. Only the follow-up sweep is skipped, so this
 * record means "there was news and I had nowhere to put it".
 *
 * EDGE-TRIGGERED: AT MOST one record per unbroken stretch at capacity, emitted
 * when the shift ENTERS that state, not once per tick while it stays there. How
 * long the stretch lasted is recoverable from the next record's `ts`.
 *
 * At most, not exactly: the emit sits inside `loop.ts`'s `changed && k <= 0`
 * branch, so it needs a wake that reports a CHANGED cursor. A shift that fills
 * up and stays full while the hub reports nothing new produces no record at all,
 * and the absence of one is not evidence the shift had free slots.
 *
 * FILE-ONLY, for the same reason as `ParkedEvent`. On the socket it is both
 * redundant and harmful: every `ShiftCapacity` response already carries live
 * `cap`, `free`, and `running`, so this record restates on the wire what the
 * response states anyway — and queueing it satisfies a parked `next` with news
 * that nothing happened. In the file, which has no response envelope, it is the
 * only thing distinguishing a saturated shift from an idle one.
 */
export interface CapacityEvent {
  type: 'capacity';
  inFlight: number;
  cap: number;
}

/**
 * The shift declined to start new work because the volume holding its work root
 * is nearly full.
 *
 * EDGE-TRIGGERED, like `CapacityEvent`: one record per low-disk EPISODE, not one
 * per tick. A shift that sits on a full disk for an hour writes this once, and
 * the recovery is legible from the timestamp of whatever it dispatches next.
 *
 * FILE-ONLY, for the same reason as `CapacityEvent` and `ParkedEvent`: a parked
 * `shift next` must not be woken by news that nothing happened. In the file it
 * is the only thing separating "this shift had no work" from "this shift had
 * work and could not safely take it".
 *
 * `freeBytes` and `floorBytes` are both carried so the record is self-contained.
 * A reader must be able to tell an operator who set an unreachable floor from a
 * genuinely full disk without knowing what the shift was configured with.
 */
export interface LowDiskEvent {
  type: 'low-disk';
  /** The measured directory: the work root, or its nearest existing ancestor. */
  path: string;
  freeBytes: number;
  floorBytes: number;
}

/** A hub call failed. `workflow` is present for per-workflow whats_next and release calls. */
export interface HubErrorEvent {
  type: 'hub-error';
  op: 'wake' | 'whats_next' | 'roster_sync' | 'release';
  workflow?: string;
  message: string;
}

/** A legacy order named a def with no cached bundle, so it was left for pickup. */
export interface BundleMissEvent {
  type: 'bundle-miss';
  workflow: string;
  def: string;
}

/**
 * The shift refused one order. Capacity, expiry, scope-change, verification,
 * and metadata refusal reasons hand its claim back to the hub; malformed and
 * unsupported reasons leave it for the pickup window. A dropped unit of work
 * is a record, not a debug aside. `reason` is the stable machine
 * discriminator; `message` is the human text.
 */
export interface OrderDroppedEvent {
  type: 'order-dropped';
  workflow: string;
  run: string;
  step: string;
  reason:
    | 'malformed-digest'
    | 'malformed-worker'
    | 'unsupported-worker'
    | 'verification-failed'
    | 'metadata-unavailable'
    | 'agent-lane-closed'
    | 'dispatch-cap-full'
    | 'agent-cap-full'
    | 'claim-expired'
    | 'scope-changed';
  message: string;
}

/**
 * The shift STOPPED because the machine underneath it is broken, and named the
 * fault. The last record a wedged shift writes; the process exits non-zero
 * immediately after.
 *
 * WHY THIS EXISTS AS ITS OWN RECORD, rather than one more `hub-error`. A shift
 * whose host temp directory vanished — which a macOS reboot does to any process
 * that survives it — keeps polling forever, and every hub call fails with
 * undici's generic `fetch failed`. From the outside that is indistinguishable
 * from a hub outage: `pgrep` shows the process, `shift end` answers, and the
 * log fills with records that attribute a LOCAL fault to the network. This
 * record is the one that says the cause is here, on this machine, and that no
 * amount of waiting will fix it.
 *
 * `faults` is never empty. That invariant is what separates this record from
 * every retryable failure: a hub outage, a rate-limit ban and an expired
 * credential all self-heal, so the shift keeps working through them and emits
 * nothing here. A record exists only when a human must change something on the
 * host.
 *
 * `streak` is how many consecutive hub calls failed before the check ran, and
 * is 0 for the pre-flight the shift runs at start, before any hub call. It is
 * evidence, not a cause: the streak is only what PROMPTED the check, and the
 * `faults` are why the shift stopped.
 *
 * ON THE SOCKET AS WELL AS IN THE FILE, unlike `parked` and `capacity`. A
 * parked `owenloop shift next` must block until there is something to report,
 * and "the shift you are waiting on is dead" is the most report-worthy thing
 * that can happen to it — a client that stays parked on a socket whose server
 * is about to close waits for work that will never come.
 */
export interface WedgedEvent {
  type: 'wedged';
  faults: HostFault[];
  streak: number;
}

/**
 * The poll loop has made no progress — no hub call settled and no cycle
 * completed — for longer than the shift's stall threshold. WATCHDOG-EMITTED, from a timer that does not depend on the loop:
 * issue #300 was a daemon whose loop sat awaiting one hub call for hours,
 * writing nothing, while `shift status` still answered — the loop cannot
 * report its own hang, so something outside it must.
 *
 * EDGE-TRIGGERED like `capacity` and `low-disk`: one record per stall episode,
 * re-armed by the next completed cycle. `lastPollAt` is the wall-clock time
 * of the last completed cycle (`null` if none has completed since start) —
 * the same fact `shift status` reports as `last_poll_at`, so a reader can
 * line the two up. `sinceMs` is how long the loop has made NO progress: no
 * hub call settled and no cycle completed. A cycle serialises many calls, so
 * it is measured from the last settled call, not the last cycle.
 *
 * ON THE SOCKET AS WELL AS IN THE FILE, for the reason `wedged` is: a parked
 * `owenloop shift next` is waiting on a loop that is no longer polling, and
 * that is the most report-worthy thing that can happen to it.
 */
export interface StalledEvent {
  type: 'stalled';
  lastPollAt: number | null;
  sinceMs: number;
}

/**
 * Periodic proof of life. FILE-ONLY (see `ParkedEvent`): it carries nothing
 * an operator has to act on, so it must not wake a parked `shift next`.
 *
 * Issue #300's daemon was silent for hours and NOTHING distinguished "idle and
 * healthy" from "hung": an idle loop writes no lines either. This record makes
 * the silence readable — a `shift.log` whose heartbeats stopped names the
 * minute the process stopped doing anything, and one whose heartbeats
 * continue with a frozen `cyclesCompleted` names a loop that is alive but not
 * polling. `hubFailureStreak` is the same counter the host preflight reads,
 * and `stalled` mirrors whether a `stalled` record is currently outstanding.
 */
export interface HeartbeatEvent {
  type: 'heartbeat';
  cyclesCompleted: number;
  lastPollAt: number | null;
  hubFailureStreak: number;
  stalled: boolean;
}

/**
 * The socket event FIFO overflowed and discarded its oldest event. Written
 * STRAIGHT to the file sink, never through the loop's `emit()` — `emit()` feeds
 * the very queue that overflowed, so routing this through it would recurse
 * under exactly the load that produced it. `dropped` is cumulative for the
 * shift process, so each record states the running total lost so far.
 */
export interface EventQueueOverflowEvent {
  type: 'event-queue-overflow';
  dropped: number;
}

/**
 * The per-step failure brake paused dispatch for a step (either short backoff
 * or the 30-minute circuit breaker after repeated consecutive failures).
 * Reaches both `shift.log` and `shift next` so an operator can immediately see
 * why a step stopped dispatching instead of discovering a silent 30m pause.
 */
export interface StepBrakedEvent {
  type: 'step-braked';
  workflow: string;
  run?: string;
  step: string;
  key?: string;
  failures: number;
  circuitBreaker: boolean;
  waitMs: number;
  nextAllowedAt: number;
}

/**
 * What a construction site builds: the event's own payload, with no identity
 * and no timestamp. Every consumer receives the stamped `ShiftEvent` instead.
 */
export type ShiftEventBody =
  | DispatchedEvent
  | ReapedEvent
  | FailedEvent
  | GateEvent
  | EndedEvent
  | ParkedEvent
  | CapacityEvent
  | HubErrorEvent
  | BundleMissEvent
  | OrderDroppedEvent
  | EventQueueOverflowEvent
  | WedgedEvent
  | LowDiskEvent
  | StalledEvent
  | HeartbeatEvent
  | StepBrakedEvent;

/**
 * The identity every event carries, added once on a shared envelope rather than
 * per variant.
 *
 * This is what makes one record SELF-DESCRIBING: a consumer holding a single
 * line from an unknown machine can place it in time (`ts`) and attribute it to
 * one shift process (`shiftId`) with no external context. That property is what
 * lets the on-disk log, the socket, and a future uploader be three consumers of
 * ONE contract instead of three shapes.
 */
export interface ShiftEventEnvelope {
  /** ISO-8601 UTC with milliseconds, e.g. `2026-08-13T18:04:11.412Z`. */
  ts: string;
  /** The shift's human name — live-mutable via `clock_in`, so it can change between records. */
  shift: string;
  /** The shift process incarnation's id (`shf_<uuid>`); `''` when undeclared. Stable for the process. */
  shiftId: string;
}

/** A body plus its envelope: what every consumer actually receives. */
export type ShiftEvent = ShiftEventBody & ShiftEventEnvelope;

/** Who emitted an event. `id` is `''` when the emitter declared no shift id. */
export interface ShiftIdentity {
  name: string;
  id: string;
}

/**
 * Stamp a body with its envelope. The ONE place the envelope is constructed —
 * every emitter (the loop's `emit()`, the daemon's `ended`, the runtime's worker
 * failures and startup record) routes through here so no consumer can receive a
 * half-stamped record.
 */
export function stampShiftEvent(
  body: ShiftEventBody,
  identity: ShiftIdentity,
  now: number,
): ShiftEvent {
  return {
    ...body,
    ts: new Date(now).toISOString(),
    shift: identity.name,
    shiftId: identity.id,
  };
}

export interface ShiftCapacity {
  cap: number;
  free: number;
  running: number;
  events: ShiftEvent[];
}

export interface ShiftInFlightItem {
  workflow: string;
  run: string;
  step?: string;
  kind: 'exec' | 'agent-run';
  pid?: number;
  /** Matched crews reported by the hub at offer time; omitted when unknown. */
  crews?: string[];
}

export interface ShiftBrakedStep {
  workflow: string;
  step: string;
  key?: string;
  failures: number;
  circuit_breaker: boolean;
  remaining_ms: number;
  next_allowed_at: number;
}

export interface ShiftStatus {
  name: string;
  shift_id?: string;
  /** OS process ID of the shift daemon answering this status probe. */
  pid?: number;
  origin?: string;
  workflow?: string;
  serve_crews: string[];
  serve_scopes?: string[];
  cap: number;
  free: number;
  running: number;
  agent_ceiling: number;
  /** Configured max concurrent agent cap before execReserve adjustment, when supplied by the runtime. */
  max_concurrent_agents?: number;
  /** Effective command-lane slot reserve deducted from cap when computing agent_ceiling. */
  exec_reserve?: number;
  attended_at: number | null;
  started_at: number;
  /**
   * Issue #300 liveness facts. `last_poll_at` is the wall-clock time the poll
   * loop last COMPLETED a cycle (`null` before the first), and
   * `cycles_completed` the running count. A status whose `started_at` is hours
   * old and whose `last_poll_at` is also hours old names a hung loop — which a
   * status made only of capacity numbers never could.
   */
  last_poll_at: number | null;
  cycles_completed: number;
  /** Live and reserved in-flight children, when supplied by the runtime. */
  in_flight?: ShiftInFlightItem[];
  /** Steps currently paused by the per-step failure brake / circuit breaker. */
  braked_steps?: ShiftBrakedStep[];
  /** Present and `true` only while this shift is draining; omitted when false. */
  draining?: true;
  /** Last revision applied by a host-supervisor `reconfigure` op. */
  applied_revision?: number;
}

export interface ShiftError {
  error: string;
}

export type ShiftResponse = ShiftCapacity | ShiftStatus | ShiftError | { ok: true; ended: true };

export function isShiftError(value: unknown): value is ShiftError {
  return typeof value === 'object' && value !== null && typeof (value as { error?: unknown }).error === 'string';
}
