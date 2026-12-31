/**
 * Shift daemon: owns one Unix socket, one self-driven ShiftLoop, a bounded
 * local event FIFO, and at most one parked `next` client.
 *
 * The loop remains the only owner of hub cursor, presence cadence, capacity,
 * dispatch, and child reconciliation. This wrapper only translates local socket
 * requests and loop observations into the Phase 2 JSON-lines protocol.
 */
import { timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  type Stats,
} from 'node:fs';
import { dirname } from 'node:path';
import { createServer, createConnection, type Server, type Socket } from 'node:net';

import type { HubClient } from '../hub/client.ts';
import type { ShiftLoop } from '../shift/loop.ts';
import {
  MAX_EVENT_QUEUE,
  MAX_REQUEST_LINE_BYTES,
  MAX_RESPONSE_LINE_BYTES,
  OVERLAP_ERROR,
  stampShiftEvent,
  type ShiftCapacity,
  type ShiftError,
  type ShiftEvent,
  type ShiftEventBody,
  type ShiftRequest,
  type ShiftResponse,
  type ShiftStatus,
} from './protocol.ts';
import { shiftSocketAddress, shiftStartupLockPath } from './socket-address.ts';
import { validateScopeList } from './scopes.ts';
import { truncateEventToBytes } from './truncate.ts';

export interface ShiftDaemonOptions {
  socketPath: string;
  stateDir: string;
  /**
   * Optional shared startup lock socket (e.g. `<baseStateDir>/s/.name.lock`)
   * held across `beforeBind` and socket `listen()` to serialize concurrent
   * explicit-name starts without a TOCTOU race.
   */
  sharedStartupLockPath?: string;
  /** Optional check executed inside `sharedStartupLockPath` immediately before binding. */
  beforeBind?: () => Promise<void>;
  /** Invoked once the Unix socket is bound and listening, right before the loop starts. */
  onListening?: () => void;
  loop: ShiftLoop;
  hub: HubClient;
  now: () => number;
  startedAt: number;
  shiftId?: string;
  /** OS process ID reported in `status` responses; defaults to `process.pid`. */
  pid?: number;
  origin?: string;
  workflow?: string;
  err: (line: string) => void;
  /**
   * Called with each already-stamped event this daemon SYNTHESIZES rather than
   * receives through `onEvent` — today `event-queue-overflow` and `ended`.
   *
   * These two are the only shift events that never pass through `emit()` in
   * `loop.ts`, so they are the only ones a second consumer would otherwise never
   * see. In `runtime.ts` this callback is the on-disk log sink, which is what
   * makes the file and the socket carry the same record set.
   *
   * The callback must write somewhere that is NOT this daemon's queue. For
   * `event-queue-overflow` that is load-bearing: the queue is what overflowed.
   */
  onSynthesized?: (event: ShiftEvent) => void;
  /** When true, this shift is managed by a host supervisor and rejects direct crew mutations. */
  hostManaged?: boolean;
  /** Optional supervisor control token required on `reconfigure` / `drain` / `end` for host-managed shifts. */
  controlToken?: string;
  /** Optional hook invoked before applying a `reconfigure` request (e.g. re-reading sealed host snapshot). */
  onReconfigure?: (req: Extract<ShiftRequest, { op: 'reconfigure' }>) => Promise<void> | void;
}

export interface ShiftDaemon {
  run(): Promise<number>;
  /** Stop the daemon. `end` performs the final attendance-clearing ping. */
  stop(reason?: 'end' | 'signal' | 'loop'): void;
  status(): ShiftStatus;
  /** Callback passed into createShiftLoop for local dispatch observations. */
  onEvent(event: ShiftEvent): void;
  socketPath: string;
}

interface ParkedNext {
  socket: Socket;
  timer: NodeJS.Timeout | undefined;
  workflow?: string;
}

interface FileIdentity {
  dev: number;
  ino: number;
  ctimeMs: number;
}

/** Exported for tests. */
export interface StartupLock {
  path: string;
  server: Server;
  identity: FileIdentity;
}

const REQUEST_IDLE_TIMEOUT_MS = 5_000;
const SHUTDOWN_GRACE_MS = 500;

function serializedResponseBytes(response: ShiftCapacity): number {
  return Buffer.byteLength(`${JSON.stringify(response)}\n`, 'utf8');
}

/**
 * A single event can be larger than the response ceiling. It is delivered once
 * with its string fields shortened and an explicit marker instead of blocking
 * every later event in the FIFO forever.
 *
 * The algorithm lives in `truncate.ts` and is SHARED with the on-disk log sink,
 * so the file's line ceiling and the wire's are one rule with one
 * implementation. Only the byte accounting differs, and that is what the
 * callback supplies: here, a whole response envelope carrying this one event.
 */
function truncateEventForResponse(event: ShiftEvent, envelope: Omit<ShiftCapacity, 'events'>): ShiftEvent {
  return truncateEventToBytes(event, MAX_RESPONSE_LINE_BYTES, (candidate) =>
    serializedResponseBytes({ ...envelope, events: [candidate] }));
}

function fileIdentity(stat: Stats): FileIdentity {
  return { dev: stat.dev, ino: stat.ino, ctimeMs: stat.ctimeMs };
}

function sameFileIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.ctimeMs === right.ctimeMs;
}

function errorResponse(message: string): ShiftError {
  return { error: message };
}

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isStaleSocketError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ECONNREFUSED' || code === 'ENOENT' || code === 'ENOTCONN' || code === 'EPIPE' || code === 'ETIMEDOUT';
}

const PROBE_RESET_ATTEMPTS = 3;
const PROBE_RESET_RETRY_MS = 10;

function probeOnce(path: string, connect: (path: string) => Socket): Promise<'active' | 'stale' | 'reset'> {
  return new Promise<'active' | 'stale' | 'reset'>((resolve, reject) => {
    const socket = connect(path);
    let settled = false;
    const settle = (): boolean => {
      if (settled) return false;
      settled = true;
      socket.destroy();
      return true;
    };
    socket.once('connect', () => { if (settle()) resolve('active'); });
    socket.on('error', (error: unknown) => {
      if (!settle()) return;
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ECONNRESET') resolve('reset');
      else if (isStaleSocketError(error)) resolve('stale');
      else reject(error);
    });
    socket.setTimeout(250, () => { if (settle()) resolve('stale'); });
  });
}

/**
 * A reset means a peer closed or bound the socket mid-probe: it is retried, and a persistent reset is reported active, never stale.
 * Exported for tests.
 */
export async function probeSocket(
  path: string,
  options: { connect?: (path: string) => Socket; attempts?: number; retryDelayMs?: number } = {},
): Promise<'active' | 'stale'> {
  const connect = options.connect ?? ((p: string) => createConnection(shiftSocketAddress(p)));
  const attempts = options.attempts ?? PROBE_RESET_ATTEMPTS;
  const retryDelayMs = options.retryDelayMs ?? PROBE_RESET_RETRY_MS;
  for (let attempt = 1; ; attempt++) {
    const outcome = await probeOnce(path, connect);
    if (outcome !== 'reset') return outcome;
    if (attempt >= attempts) return 'active';
    await new Promise<void>((resolve) => setTimeout(resolve, retryDelayMs));
  }
}

async function bindStartupLock(path: string): Promise<Server> {
  const lockServer = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        lockServer.off('listening', onListening);
        reject(error);
      };
      const onListening = (): void => {
        lockServer.off('error', onError);
        resolve();
      };
      lockServer.once('error', onError);
      lockServer.once('listening', onListening);
      lockServer.listen(shiftSocketAddress(path));
    });
    return lockServer;
  } catch (error) {
    try { lockServer.close(); } catch { /* not listening */ }
    throw error;
  }
}

function shellQuoteArg(value: string): string {
  return /^[a-zA-Z0-9][a-zA-Z0-9_.:/#-]*$/u.test(value)
    ? value
    : `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Acquire an atomic, probeable startup lock.
 *
 * The lock is itself a Unix listener. `listen()` is the atomic acquisition
 * point, and a crashed owner leaves a socket path that a successor can probe;
 * ownership therefore does not depend on a PID that the OS could later reuse.
 * Exported for tests.
 */
export async function acquireLockSocket(
  lockPath: string,
  targetPath: string,
  waitMs = 2_000,
  probe: (path: string) => Promise<'active' | 'stale'> = (p) => probeSocket(p),
): Promise<StartupLock> {
  mkdirSync(dirname(lockPath), { recursive: true });
  const waitUntil = Date.now() + waitMs;
  for (;;) {
    try {
      const lockServer = await bindStartupLock(lockPath);
      try {
        chmodSync(lockPath, 0o600);
        return { path: lockPath, server: lockServer, identity: fileIdentity(lstatSync(lockPath)) };
      } catch (error) {
        try { lockServer.close(); } catch { /* best effort */ }
        try { unlinkSync(lockPath); } catch { /* best effort */ }
        throw error;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'EADDRINUSE') throw error;
    }

    let current: Stats;
    try {
      current = lstatSync(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') continue;
      throw error;
    }
    if (!current.isSocket()) {
      throw new Error(`cannot start shift daemon: startup lock ${lockPath} exists and is not a socket`);
    }

    const observedIdentity = fileIdentity(current);
    if (await probe(lockPath) === 'active') {
      if (Date.now() >= waitUntil) {
        throw new Error(`cannot start shift daemon: another daemon is starting at ${targetPath}`);
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      continue;
    }

    let currentAgain: Stats;
    try {
      currentAgain = lstatSync(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') continue;
      throw error;
    }
    if (!sameFileIdentity(observedIdentity, fileIdentity(currentAgain))) continue;
    // ACCEPTED LIMITATION: this lstat-then-unlink sequence is not atomic. A
    // same-user hostile local process could substitute the path between the
    // check and unlink, but the 0600 socket is in the user's own state
    // directory, where that process already has direct write access.
    try {
      unlinkSync(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw error;
    }
  }
}

async function acquireStartupLock(socketPath: string): Promise<StartupLock> {
  return acquireLockSocket(shiftStartupLockPath(socketPath), socketPath);
}

function releaseStartupLock(lock: StartupLock): void {
  try { lock.server.close(); } catch { /* already closed */ }
  try {
    const current = lstatSync(lock.path);
    if (sameFileIdentity(lock.identity, fileIdentity(current))) unlinkSync(lock.path);
  } catch {
    // The lock may already have been reclaimed after a crash or operator action.
  }
}

function forceCloseSocket(socket: Socket): void {
  socket.unref();
  try {
    // resetAndDestroy aborts queued writes instead of waiting for a client
    // that stopped reading. Older Node versions fall back to destroy().
    if (typeof socket.resetAndDestroy === 'function') socket.resetAndDestroy();
    else socket.destroy();
  } catch {
    socket.destroy();
  }
}

function writeResponse(socket: Socket, response: ShiftResponse): void {
  if (socket.destroyed) return;
  try {
    socket.end(`${JSON.stringify(response)}\n`, () => socket.destroy());
  } catch {
    forceCloseSocket(socket);
  }
}

function validateRequest(value: unknown): ShiftRequest | ShiftError {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return errorResponse('request must be a JSON object');
  const obj = value as Record<string, unknown>;
  const op = obj['op'];
  if (op === 'status') return { op };
  if (op === 'end') {
    const controlToken = obj['controlToken'];
    if (controlToken !== undefined && typeof controlToken !== 'string') {
      return errorResponse('end controlToken must be a string');
    }
    return { op: 'end', ...(controlToken !== undefined ? { controlToken } : {}) };
  }
  if (op === 'drain') {
    const revision = obj['revision'];
    if (
      revision !== undefined &&
      (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0)
    ) {
      return errorResponse('drain revision must be a non-negative integer');
    }
    const controlToken = obj['controlToken'];
    if (controlToken !== undefined && typeof controlToken !== 'string') {
      return errorResponse('drain controlToken must be a string');
    }
    return {
      op: 'drain',
      ...(revision !== undefined ? { revision } : {}),
      ...(controlToken !== undefined ? { controlToken } : {}),
    };
  }
  if (op === 'next') {
    const wait = obj['wait_ms'];
    if (typeof wait !== 'number' || !Number.isFinite(wait) || wait < 0) {
      return errorResponse('next wait_ms must be a finite non-negative number');
    }
    const wf = obj['workflow'];
    if (wf !== undefined && (typeof wf !== 'string' || wf.trim() === '')) {
      return errorResponse('next workflow must be a non-empty string when provided');
    }
    return { op: 'next', wait_ms: wait, ...(wf !== undefined ? { workflow: wf.trim() } : {}) };
  }
  if (op === 'clock_in') {
    const name = obj['name'];
    const crews = obj['serve_crews'];
    if (typeof name !== 'string' || name.trim() === '' || name.trim().length > 200) {
      return errorResponse('clock_in name must be a non-empty string of at most 200 characters');
    }
    if (!Array.isArray(crews) || !crews.every((crew) => typeof crew === 'string' && crew.trim() !== '')) {
      return errorResponse('clock_in serve_crews must be an array of non-empty crew names');
    }
    return {
      op: 'clock_in',
      name: name.trim(),
      serve_crews: crews.map((crew) => (crew as string).trim()),
    };
  }
  if (op === 'add_crews' || op === 'remove_crews') {
    const crews = obj['crews'];
    if (!Array.isArray(crews) || crews.length === 0 || !crews.every((crew) => typeof crew === 'string' && crew.trim() !== '' && crew.trim().length <= 200)) {
      return errorResponse(`${op} crews must be a non-empty array of non-empty crew names`);
    }
    const deduped: string[] = [];
    for (const raw of crews) {
      const trimmed = (raw as string).trim();
      if (!deduped.includes(trimmed)) deduped.push(trimmed);
    }
    return { op, crews: deduped };
  }
  if (op === 'reconfigure') {
    const revision = obj['revision'];
    if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0) {
      return errorResponse('reconfigure revision must be a non-negative integer');
    }
    const crews = obj['crews'];
    if (
      !Array.isArray(crews) ||
      crews.length === 0 ||
      !crews.every((crew) => typeof crew === 'string' && crew.trim() !== '' && crew.trim().length <= 200)
    ) {
      return errorResponse('reconfigure crews must be a non-empty array of non-empty crew names');
    }
    const deduped: string[] = [];
    for (const raw of crews) {
      const trimmed = (raw as string).trim();
      if (!deduped.includes(trimmed)) deduped.push(trimmed);
    }
    const rawScopes = obj['scopes'];
    let scopes: string[] | undefined;
    if (rawScopes !== undefined) {
      const checked = validateScopeList(rawScopes, 'reconfigure scopes');
      if (!checked.ok) {
        return errorResponse(checked.errors[0]!);
      }
      scopes = checked.scopes;
    }
    const maxConcurrentAgents = obj['maxConcurrentAgents'];
    if (
      maxConcurrentAgents !== undefined &&
      (typeof maxConcurrentAgents !== 'number' || !Number.isInteger(maxConcurrentAgents) || maxConcurrentAgents < 1)
    ) {
      return errorResponse('reconfigure maxConcurrentAgents must be a positive integer');
    }
    const dispatchCap = obj['dispatchCap'];
    if (
      dispatchCap !== undefined &&
      (typeof dispatchCap !== 'number' || !Number.isInteger(dispatchCap) || dispatchCap < 1)
    ) {
      return errorResponse('reconfigure dispatchCap must be a positive integer');
    }
    const controlToken = obj['controlToken'];
    if (controlToken !== undefined && typeof controlToken !== 'string') {
      return errorResponse('reconfigure controlToken must be a string');
    }
    return {
      op: 'reconfigure',
      revision,
      crews: deduped,
      ...(scopes !== undefined ? { scopes } : {}),
      ...(maxConcurrentAgents !== undefined ? { maxConcurrentAgents } : {}),
      ...(dispatchCap !== undefined ? { dispatchCap } : {}),
      ...(controlToken !== undefined ? { controlToken } : {}),
    };
  }
  return errorResponse(typeof op === 'string' ? `unknown operation '${op}'` : 'request requires an operation');
}

export function createShiftDaemon(opts: ShiftDaemonOptions): ShiftDaemon {
  let server: Server | undefined;
  let socketIdentity: FileIdentity | undefined;
  let opened = false;
  let shutdownStarted = false;
  let shutdownReason: 'end' | 'signal' | 'loop' | undefined;
  let shutdownPromise: Promise<void> | undefined;
  let loopPromise: Promise<number> | undefined;
  let parked: ParkedNext | undefined;
  let shutdownGraceTimer: NodeJS.Timeout | undefined;
  let scopeMutationChain: Promise<void> = Promise.resolve();
  const connections = new Set<Socket>();
  const shutdownSockets = new Set<Socket>();
  const events: ShiftEvent[] = [];

  /**
   * How many events the FIFO has evicted since this daemon started, and the
   * cumulative count at which the NEXT overflow record is written.
   *
   * Reporting every eviction is not an option: an unattended shift — no client
   * ever calls `next`, so nothing ever drains the queue — evicts one event per
   * event forever, and a per-eviction record would roughly double the volume of
   * a file this change does not rotate.
   *
   * Reporting only the first eviction is not an option either: that record says
   * `dropped: 1` and is never corrected, so the operator reading the file learns
   * that loss STARTED and never learns its size.
   *
   * So: report at each power of ten (1, 10, 100, 1000, …). At most ~7 records
   * for any run a real machine can produce, the first arrives immediately, and
   * every record carries a current cumulative total.
   */
  let dropped = 0;
  let nextOverflowReport = 1;

  /** Attach the `{ts, shift, shiftId}` envelope this daemon is responsible for. */
  const stamp = (body: ShiftEventBody): ShiftEvent =>
    stampShiftEvent(body, { name: opts.loop.getShift().name, id: opts.shiftId ?? '' }, opts.now());

  const capacity = (): Omit<ShiftCapacity, 'events'> => {
    const cap = opts.loop.getCap();
    const free = opts.loop.freeCapacity();
    return { cap, free, running: cap - free };
  };

  const status = (): ShiftStatus => {
    const shift = opts.loop.getShift();
    const serveScopes = opts.loop.getServeScopes?.() ?? [];
    const scopesField = serveScopes.length > 0 ? { serve_scopes: serveScopes } : {};
    const snapshot = opts.loop.getStatusSnapshot?.();
    const braked = opts.loop.getBrakedSteps?.();
    const brakedField = braked !== undefined && braked.length > 0 ? { braked_steps: braked } : {};
    const drainingField = opts.loop.isDraining?.() === true ? { draining: true as const } : {};
    const appliedRevision = opts.loop.getAppliedRevision?.();
    const revisionField = appliedRevision !== undefined ? { applied_revision: appliedRevision } : {};
    const maxConcurrentAgents = opts.loop.getMaxConcurrentAgents?.();
    const maxAgentsField =
      maxConcurrentAgents !== undefined ? { max_concurrent_agents: maxConcurrentAgents } : {};
    const execReserve = opts.loop.getExecReserve?.();
    const execReserveField = execReserve !== undefined ? { exec_reserve: execReserve } : {};
    if (snapshot !== undefined) {
      return {
        name: shift.name,
        ...(opts.shiftId !== undefined ? { shift_id: opts.shiftId } : {}),
        pid: opts.pid ?? process.pid,
        ...(opts.origin !== undefined ? { origin: opts.origin } : {}),
        ...(opts.workflow !== undefined ? { workflow: opts.workflow } : {}),
        serve_crews: shift.serveCrews,
        ...scopesField,
        cap: snapshot.cap,
        free: snapshot.free,
        running: snapshot.running,
        agent_ceiling: opts.loop.agentCeiling(),
        ...maxAgentsField,
        ...execReserveField,
        attended_at: opts.loop.getAttendedAt() ?? null,
        started_at: opts.startedAt,
        last_poll_at: opts.loop.getLastPollAt() ?? null,
        cycles_completed: opts.loop.getCyclesCompleted(),
        in_flight: snapshot.inFlight,
        ...brakedField,
        ...drainingField,
        ...revisionField,
      };
    }
    const inFlight = opts.loop.getInFlight?.();
    return {
      name: shift.name,
      ...(opts.shiftId !== undefined ? { shift_id: opts.shiftId } : {}),
      pid: opts.pid ?? process.pid,
      ...(opts.origin !== undefined ? { origin: opts.origin } : {}),
      ...(opts.workflow !== undefined ? { workflow: opts.workflow } : {}),
      serve_crews: shift.serveCrews,
      ...scopesField,
      ...capacity(),
      agent_ceiling: opts.loop.agentCeiling(),
      ...maxAgentsField,
      ...execReserveField,
      attended_at: opts.loop.getAttendedAt() ?? null,
      started_at: opts.startedAt,
      last_poll_at: opts.loop.getLastPollAt() ?? null,
      cycles_completed: opts.loop.getCyclesCompleted(),
      ...(inFlight !== undefined ? { in_flight: inFlight } : {}),
      ...brakedField,
      ...drainingField,
      ...revisionField,
    };
  };

  const runSerializedScopeMutation = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = scopeMutationChain.then(fn, fn);
    scopeMutationChain = next.then(() => undefined, () => undefined);
    return next;
  };

  const respond = (socket: Socket, response: ShiftResponse): void => {
    writeResponse(socket, response);
  };

  const sendParked = (response: ShiftCapacity): void => {
    const current = parked;
    if (current === undefined) return;
    parked = undefined;
    if (current.timer !== undefined) clearTimeout(current.timer);
    respond(current.socket, response);
  };

  const matchesWorkflowFilter = (event: ShiftEvent, workflowFilter: string | undefined): boolean => {
    if (workflowFilter === undefined) return true;
    const evWf = (event as { workflow?: unknown }).workflow;
    // Shift-level lifecycle events (`ended`, `wedged`, `stalled`, etc.) carry no
    // `workflow` field and always wake any parked waiter.
    if (typeof evWf !== 'string' || evWf === '') return true;
    return evWf === workflowFilter;
  };

  const capacityResponse = (workflowFilter?: string): ShiftCapacity => {
    const envelope = capacity();
    const selected: ShiftEvent[] = [];
    const consumedIndices: number[] = [];
    for (let i = 0; i < events.length; i++) {
      const next = events[i]!;
      if (!matchesWorkflowFilter(next, workflowFilter)) continue;
      const candidate = { ...envelope, events: [...selected, next] };
      if (serializedResponseBytes(candidate) <= MAX_RESPONSE_LINE_BYTES) {
        selected.push(next);
        consumedIndices.push(i);
        continue;
      }
      if (selected.length > 0) break;

      // Never let one pathological event block the FIFO permanently. The
      // original event is consumed once as a marked, size-safe representation.
      const shortened = truncateEventForResponse(next, envelope);
      selected.push(shortened);
      consumedIndices.push(i);
    }
    for (let i = consumedIndices.length - 1; i >= 0; i--) {
      events.splice(consumedIndices[i]!, 1);
    }
    return { ...envelope, events: selected };
  };

  const enqueue = (event: ShiftEvent): void => {
    if (events.length >= MAX_EVENT_QUEUE) {
      events.shift();
      opts.err(`shift event queue overflow — dropping oldest event`);
      dropped += 1;
      if (dropped === nextOverflowReport) {
        nextOverflowReport *= 10;
        // DIRECT to the caller's sink — never enqueue(). enqueue() feeds the
        // very queue that just overflowed, so an overflow event routed through
        // it would evict another event, overflow again, and recurse under
        // exactly the load that produced the overflow.
        try {
          opts.onSynthesized?.(stamp({ type: 'event-queue-overflow', dropped }));
        } catch (e) {
          opts.err(`shift event sink failed: ${e instanceof Error ? e.message : String(e)} (continuing)`);
        }
      }
    }
    events.push(event);
    if (parked !== undefined && matchesWorkflowFilter(event, parked.workflow)) {
      sendParked(capacityResponse(parked.workflow));
    }
  };

  const onEvent = (event: ShiftEvent): void => enqueue(event);

  const cleanupSocket = (): void => {
    if (!opened) return;
    try {
      const current = lstatSync(opts.socketPath);
      if (!current.isSocket()) return;
      if (socketIdentity !== undefined && !sameFileIdentity(socketIdentity, fileIdentity(current))) return;
      unlinkSync(opts.socketPath);
    } catch {
      // The socket may already have been removed by an operator or a failed bind.
    }
    opened = false;
  };

  const closeListening = async (): Promise<void> => {
    if (server === undefined) {
      cleanupSocket();
      return;
    }
    const current = server;
    server = undefined;

    // Node removes a Unix socket by pathname when Server.close() completes.
    // If another process replaced our path after the original socket was
    // unlinked, move the successor aside until the old server has closed. This
    // prevents the old server from removing the successor by pathname.
    let preservedPath: string | undefined;
    try {
      const currentPath = lstatSync(opts.socketPath);
      if (socketIdentity !== undefined && currentPath.isSocket() && !sameFileIdentity(socketIdentity, fileIdentity(currentPath))) {
        preservedPath = `${opts.socketPath}.closing-${process.pid}-${Date.now()}`;
        renameSync(opts.socketPath, preservedPath);
      }
    } catch {
      // The path may already be absent; the server can still be closed.
    }

    const restoreSuccessor = (): void => {
      if (preservedPath === undefined) return;
      try {
        try {
          lstatSync(opts.socketPath);
          unlinkSync(preservedPath);
        } catch {
          renameSync(preservedPath, opts.socketPath);
        }
      } catch {
        // Best effort. Never remove a path that appeared after the rename.
      }
    };

    if (preservedPath !== undefined) {
      // Do not await the callback: an end request must still be able to write
      // its acknowledgement on the already accepted connection. The successor
      // is restored when the old listener has finished closing.
      try {
        current.close(() => restoreSuccessor());
      } catch {
        restoreSuccessor();
      }
    } else {
      // Do not await the callback: an end request must still be able to write
      // its acknowledgement on the already accepted connection.
      try {
        current.close();
      } catch {
        // already closed
      }
    }
    cleanupSocket();
  };

  const finalClear = async (): Promise<void> => {
    const shift = opts.loop.getShift();
    const serveScopes = opts.loop.getServeScopes?.() ?? [];
    try {
      await opts.hub.presencePing({
        name: shift.name,
        serve_crews: shift.serveCrews,
        ...(serveScopes.length > 0 ? { serve_scopes: serveScopes } : {}),
	serve_capabilities: opts.loop.getServeCapabilities(),
        ...(opts.shiftId !== undefined ? { shift_id: opts.shiftId } : {}),
        started_at: opts.startedAt,
        // Deliberately omit attended_at. The merged hub contract interprets
        // omission as overwrite-to-NULL; JSON null is rejected by validation.
      });
    } catch (error) {
      opts.err(`final shift presence clear failed: ${errMsg(error)} (continuing shutdown)`);
    }
  };

  const destroyConnections = (): void => {
    for (const socket of connections) {
      if (shutdownSockets.has(socket)) continue;
      forceCloseSocket(socket);
    }
  };

  const armShutdownGrace = (): void => {
    if (shutdownGraceTimer !== undefined || connections.size === 0) return;
    shutdownGraceTimer = setTimeout(() => {
      shutdownGraceTimer = undefined;
      for (const socket of connections) forceCloseSocket(socket);
    }, SHUTDOWN_GRACE_MS);
  };

  const requestShutdown = (reason: 'end' | 'signal' | 'loop', preserve?: Socket): Promise<void> => {
    if (shutdownPromise !== undefined) {
      if (preserve !== undefined) shutdownSockets.add(preserve);
      return shutdownPromise;
    }
    shutdownStarted = true;
    shutdownReason = reason;
    shutdownSockets.clear();
    if (preserve !== undefined) shutdownSockets.add(preserve);
    if (reason === 'end') {
      if (parked !== undefined) shutdownSockets.add(parked.socket);
      // `ended` is synthesized here rather than received from the loop, so it is
      // one of the two events `emit()` in loop.ts never stamps. Stamp it once
      // and hand the SAME record to both consumers, so the socket and the file
      // agree on its `ts` down to the millisecond.
      //
      // Note the narrow meaning, which `docs/shift-logs.md` states for readers
      // of the file: `ended` is written only for `reason === 'end'` — an
      // operator ran `owenloop shift end`. A signal or a loop failure ends the
      // process without one, so a `shift.log` with no trailing `ended` record
      // describes a shift that stopped some other way, or is still running.
      const ended = stamp({ type: 'ended' });
      enqueue(ended);
      try {
        opts.onSynthesized?.(ended);
      } catch (e) {
        opts.err(`shift event sink failed: ${e instanceof Error ? e.message : String(e)} (continuing)`);
      }
    } else if (parked !== undefined) {
      // A signal or unexpected loop exit does not synthesize an `ended` event,
      // but it must not leave a client socket holding the process open forever.
      const current = parked;
      parked = undefined;
      if (current.timer !== undefined) clearTimeout(current.timer);
    }
    // Do not exempt already-responded sockets: socket.end() can still be
    // blocked on a client that stopped reading. New connections are rejected
    // by handleConnection while shutdownStarted is true.
    destroyConnections();
    opts.loop.stop();
    shutdownPromise = (async () => {
      if (loopPromise !== undefined) {
        try {
          await loopPromise;
        } catch (error) {
          opts.err(`shift loop failed during shutdown: ${errMsg(error)}`);
        }
      }
      if (shutdownReason === 'end') await finalClear();
      await closeListening();
      // The end acknowledgement and a parked `ended` response are allowed a
      // bounded flush window; an unread client must not keep the daemon alive.
      armShutdownGrace();
    })();
    return shutdownPromise;
  };

  const handleRequest = async (socket: Socket, value: unknown): Promise<void> => {
    const parsed = validateRequest(value);
    if ('error' in parsed) {
      respond(socket, parsed);
      return;
    }
    if (parsed.op === 'status') {
      respond(socket, status());
      return;
    }
    if (shutdownStarted && parsed.op !== 'end') {
      respond(socket, errorResponse('shift daemon is ending'));
      return;
    }
    if (
      opts.hostManaged === true &&
      (parsed.op === 'clock_in' || parsed.op === 'add_crews' || parsed.op === 'remove_crews')
    ) {
      respond(
        socket,
        errorResponse(
          `cannot run '${parsed.op}' on a host-managed shift: crew scope is controlled via 'reconfigure'`,
        ),
      );
      return;
    }
    if (parsed.op === 'clock_in') {
      const result = await runSerializedScopeMutation(async (): Promise<ShiftResponse> => {
        if (shutdownStarted) return errorResponse('shift daemon is ending');
        // validateRequest completed all validation before this mutation.
        opts.loop.setShift({ name: parsed.name, serveCrews: parsed.serve_crews });
        await opts.loop.settleScopeChange?.();
        return status();
      });
      respond(socket, result);
      return;
    }
    if (parsed.op === 'add_crews') {
      const result = await runSerializedScopeMutation(async (): Promise<ShiftResponse> => {
        if (shutdownStarted) return errorResponse('shift daemon is ending');
        const current = opts.loop.getShift();
        if (current.serveCrews.length === 0) {
          return errorResponse(
            `cannot add crews to shift '${current.name}': it was started with --all and already covers all crews`,
          );
        }
        const merged = [...current.serveCrews];
        let changed = false;
        for (const crew of parsed.crews) {
          if (!merged.includes(crew)) {
            merged.push(crew);
            changed = true;
          }
        }
        if (changed) {
          opts.loop.setShift({ serveCrews: merged });
          await opts.loop.settleScopeChange?.();
        }
        return status();
      });
      respond(socket, result);
      return;
    }
    if (parsed.op === 'remove_crews') {
      const result = await runSerializedScopeMutation(async (): Promise<ShiftResponse> => {
        if (shutdownStarted) return errorResponse('shift daemon is ending');
        const current = opts.loop.getShift();
        if (current.serveCrews.length === 0) {
          return errorResponse(
            `cannot remove crew(s) from shift '${current.name}': it was started with --all (serves every crew). ` +
              `End it with 'owenloop shift end --shift ${shellQuoteArg(current.name)}' and start a shift with explicit crews instead.`,
          );
        }
        const toRemove = new Set(parsed.crews);
        const remaining = current.serveCrews.filter((crew) => !toRemove.has(crew));
        if (remaining.length === 0) {
          const requestedList = parsed.crews.map((crew) => `'${crew}'`).join(', ');
          return errorResponse(
            `cannot remove ${requestedList}: that would leave shift '${current.name}' with no crews ` +
              `(an empty crew list is not allowed and will never widen to --all). ` +
              `Run 'owenloop shift end --shift ${shellQuoteArg(current.name)}' to stop taking new work while in-flight steps finish.`,
          );
        }
        if (remaining.length !== current.serveCrews.length) {
          opts.loop.setShift({ serveCrews: remaining });
          await opts.loop.settleScopeChange?.();
        }
        return status();
      });
      respond(socket, result);
      return;
    }
    if (parsed.op === 'reconfigure') {
      if (opts.hostManaged !== true) {
        respond(socket, errorResponse("cannot run 'reconfigure' on an unmanaged shift"));
        return;
      }
      if (opts.controlToken !== undefined) {
        const supplied = parsed.controlToken;
        const expectedBuf = Buffer.from(opts.controlToken, 'utf8');
        const suppliedBuf = typeof supplied === 'string' ? Buffer.from(supplied, 'utf8') : Buffer.alloc(0);
        if (suppliedBuf.length !== expectedBuf.length || !timingSafeEqual(suppliedBuf, expectedBuf)) {
          respond(socket, errorResponse('reconfigure rejected: invalid supervisor control token'));
          return;
        }
      }
      const result = await runSerializedScopeMutation(async (): Promise<ShiftResponse> => {
        if (shutdownStarted) return errorResponse('shift daemon is ending');
        try {
          await opts.onReconfigure?.(parsed);
        } catch (error) {
          return errorResponse(`reconfigure rejected: ${errMsg(error)}`);
        }
        opts.loop.reconfigure?.({
          revision: parsed.revision,
          crews: parsed.crews,
          ...(parsed.scopes !== undefined ? { scopes: parsed.scopes } : {}),
          ...(parsed.maxConcurrentAgents !== undefined ? { maxConcurrentAgents: parsed.maxConcurrentAgents } : {}),
          ...(parsed.dispatchCap !== undefined ? { dispatchCap: parsed.dispatchCap } : {}),
        });
        await opts.loop.settleScopeChange?.();
        return status();
      });
      respond(socket, result);
      return;
    }
    if (parsed.op === 'drain') {
      if (opts.hostManaged === true && opts.controlToken !== undefined) {
        const supplied = parsed.controlToken;
        const expectedBuf = Buffer.from(opts.controlToken, 'utf8');
        const suppliedBuf = typeof supplied === 'string' ? Buffer.from(supplied, 'utf8') : Buffer.alloc(0);
        if (suppliedBuf.length !== expectedBuf.length || !timingSafeEqual(suppliedBuf, expectedBuf)) {
          respond(socket, errorResponse('drain rejected: invalid supervisor control token'));
          return;
        }
      }
      const result = await runSerializedScopeMutation(async (): Promise<ShiftResponse> => {
        if (shutdownStarted) return errorResponse('shift daemon is ending');
        opts.loop.drain?.(parsed.revision);
        await opts.loop.settleScopeChange?.();
        return status();
      });
      respond(socket, result);
      return;
    }
    if (parsed.op === 'end') {
      if (opts.hostManaged === true && opts.controlToken !== undefined) {
        const supplied = parsed.controlToken;
        const expectedBuf = Buffer.from(opts.controlToken, 'utf8');
        const suppliedBuf = typeof supplied === 'string' ? Buffer.from(supplied, 'utf8') : Buffer.alloc(0);
        if (suppliedBuf.length !== expectedBuf.length || !timingSafeEqual(suppliedBuf, expectedBuf)) {
          respond(socket, errorResponse('end rejected: invalid supervisor control token'));
          return;
        }
      }
      await requestShutdown('end', socket);
      respond(socket, { ok: true, ended: true });
      return;
    }

    // `next` is the only operation that can remain parked.
    if (parked !== undefined) {
      respond(socket, errorResponse(OVERLAP_ERROR));
      return;
    }
    opts.loop.noteAttended(opts.now());
    const current = capacityResponse(parsed.workflow);
    if (current.events.length > 0 || parsed.wait_ms === 0 || shutdownStarted) {
      respond(socket, current);
      return;
    }
    const wfFilter = parsed.workflow;
    const timer = setTimeout(() => {
      if (parked?.socket !== socket) return;
      sendParked(capacityResponse(wfFilter));
    }, parsed.wait_ms);
    parked = { socket, timer, ...(wfFilter !== undefined ? { workflow: wfFilter } : {}) };
  };

  const handleConnection = (socket: Socket): void => {
    connections.add(socket);
    if (shutdownStarted) {
      connections.delete(socket);
      forceCloseSocket(socket);
      return;
    }
    let buffer = Buffer.alloc(0);
    let replied = false;
    const replyError = (message: string): void => {
      if (replied) return;
      replied = true;
      respond(socket, errorResponse(message));
    };
    socket.setTimeout(REQUEST_IDLE_TIMEOUT_MS, () => {
      if (!replied) replyError('request timed out waiting for a complete line');
    });
    socket.on('data', (chunk: Buffer) => {
      if (replied) return;
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > MAX_REQUEST_LINE_BYTES) {
        replyError(`request line exceeds ${MAX_REQUEST_LINE_BYTES} bytes`);
        return;
      }
      const newline = buffer.indexOf(0x0a);
      if (newline === -1) return;
      replied = true;
      socket.setTimeout(0);
      const raw = buffer.subarray(0, newline).toString('utf8');
      let value: unknown;
      try {
        value = JSON.parse(raw);
      } catch {
        respond(socket, errorResponse('malformed JSON request'));
        return;
      }
      void handleRequest(socket, value).catch((error) => {
        respond(socket, errorResponse(errMsg(error)));
      });
    });
    socket.on('error', () => {
      // A client disappearing while parked is equivalent to cancellation. Do not
      // leave the single-park slot held forever.
      if (parked?.socket === socket) {
        if (parked.timer !== undefined) clearTimeout(parked.timer);
        parked = undefined;
      }
    });
    socket.on('close', () => {
      connections.delete(socket);
      shutdownSockets.delete(socket);
      if (parked?.socket === socket) {
        if (parked.timer !== undefined) clearTimeout(parked.timer);
        parked = undefined;
      }
      if (connections.size === 0 && shutdownGraceTimer !== undefined) {
        clearTimeout(shutdownGraceTimer);
        shutdownGraceTimer = undefined;
      }
    });
  };

  const openSocket = async (): Promise<void> => {
    const sharedLock = opts.sharedStartupLockPath !== undefined
      ? await acquireLockSocket(opts.sharedStartupLockPath, opts.sharedStartupLockPath, 10_000)
      : undefined;
    try {
      await opts.beforeBind?.();
      mkdirSync(opts.stateDir, { recursive: true });
      const startupLock = await acquireStartupLock(opts.socketPath);
      try {
        try {
          const current = lstatSync(opts.socketPath);
          if (!current.isSocket()) {
            throw new Error(`cannot start shift daemon: ${opts.socketPath} exists and is not a socket`);
          }
          const probedIdentity = fileIdentity(current);
          const probe = await probeSocket(opts.socketPath);
          if (probe === 'active') throw new Error(`cannot start shift daemon: another daemon is active at ${opts.socketPath}`);
          try {
            const beforeUnlink = lstatSync(opts.socketPath);
            if (!sameFileIdentity(probedIdentity, fileIdentity(beforeUnlink))) {
              throw new Error(`cannot start shift daemon: socket changed while checking ${opts.socketPath}`);
            }
            // ACCEPTED LIMITATION: this lstat-then-unlink sequence is not
            // atomic. A same-user hostile local process could substitute the
            // path between the check and unlink, but the 0600 socket is in the
            // user's own state directory, where that process already has direct
            // write access.
            unlinkSync(opts.socketPath);
          } catch (error) {
            if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw error;
          }
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          if (code !== 'ENOENT') throw error;
        }

        const nextServer = createServer(handleConnection);
        server = nextServer;
        await new Promise<void>((resolve, reject) => {
          const onError = (error: Error): void => {
            nextServer.off('listening', onListening);
            server = undefined;
            try { nextServer.close(); } catch { /* not listening */ }
            reject(error);
          };
          const onListening = (): void => {
            nextServer.off('error', onError);
            resolve();
          };
          nextServer.once('error', onError);
          nextServer.once('listening', onListening);
          nextServer.listen(shiftSocketAddress(opts.socketPath));
        });
        try {
          chmodSync(opts.socketPath, 0o600);
          socketIdentity = fileIdentity(lstatSync(opts.socketPath));
          opened = true;
        } catch (error) {
          server = undefined;
          try {
            nextServer.close();
          } catch {
            // best effort
          }
          throw error;
        }
      } finally {
        releaseStartupLock(startupLock);
      }
    } finally {
      if (sharedLock !== undefined) releaseStartupLock(sharedLock);
    }
  };

  const daemon: ShiftDaemon = {
    socketPath: opts.socketPath,
    status,
    onEvent,
    stop: (reason = 'signal') => {
      void requestShutdown(reason);
    },
    run: async () => {
      await openSocket();
      // A stop can arrive while openSocket is awaiting listen(). If shutdown
      // already won that race, close the just-opened listener and do not start
      // a loop after shutdown has completed.
      if (shutdownStarted) {
        await closeListening();
        return 0;
      }
      opts.onListening?.();
      loopPromise = opts.loop.run();
      // A signal or explicit stop can arrive in the small window between
      // binding the socket and starting the loop. Re-apply the stop after the
      // loop promise exists so an early shutdown cannot leave the loop parked.
      if (shutdownStarted) opts.loop.stop();
      try {
        await loopPromise;
      } finally {
        await requestShutdown('loop');
      }
      return 0;
    },
  };

  return daemon;
}
