/**
 * Outbound-only Standing Host Supervisor loop.
 *
 * Startup:
 *  1. Posts the frozen host policy envelope (`POST /api/host/envelope`).
 *  2. Loops on `GET /api/wake` (outbound only, with positive poll jitter): on
 *     bootstrap, wake cursor change, or 60-second fallback poll, fetches
 *     `GET /api/host/desired_shifts` first. Unrelated org cursor bumps (e.g.,
 *     active workflow steps) where desired shifts are unchanged skip redundant
 *     roster syncs, local discovery, reconciliation, and `report_state` writes
 *     until the fallback cadence elapses; real desired-shift changes react
 *     immediately on the next poll (~2–5s).
 *  3. HTTP 429 triggers exponential backoff honoring `Retry-After` (capped at
 *     5 minutes), preserving the streak across downstream failures until an
 *     entire iteration succeeds cleanly. Hub outages retain the last known
 *     desired state and back off without widening policy or disrupting running
 *     child shifts.
 *  4. `stop()` exits the loop cleanly while leaving managed child shifts
 *     running as independent daemons.
 */
import { performance } from 'node:perf_hooks';

import { computeRateLimitBackoffMs } from '../../../../src/rate-limit-backoff.ts';
import type { HubClient } from '../hub/client.ts';
import { withHubCallTimeout } from '../hub/deadline.ts';
import {
  HubError,
  type HostEnvelope,
  type ObservedShiftReport,
} from '../hub/types.ts';
import { DEFAULT_HUB_CALL_TIMEOUT_MS } from '../shift/loop.ts';
import { sanitizePortableHostText } from './authority.ts';
import type { ObservedChildShift } from './reconciler.ts';

export const DEFAULT_HOST_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_HOST_FALLBACK_SYNC_MS = 60_000;
export const DEFAULT_HOST_ROSTER_SYNC_INTERVAL_MS = DEFAULT_HOST_FALLBACK_SYNC_MS;
export const DEFAULT_HOST_POLL_JITTER_FRACTION = 0.2;
export const DEFAULT_HOST_POLL_MAX_JITTER_MS = 1_000;
export const DEFAULT_HOST_RATE_LIMIT_BASE_MS = 2_000;
export const DEFAULT_HOST_RATE_LIMIT_MAX_MS = 5 * 60_000;
export const DEFAULT_HOST_HUB_CALL_TIMEOUT_MS = DEFAULT_HUB_CALL_TIMEOUT_MS;
const DEFAULT_TRANSIENT_ERROR_BASE_MS = 2_000;

export interface HostLoopOptions {
  hub: HubClient;
  envelope: HostEnvelope;
  /** Optional live local authority reloader invoked on startup, reconnect, and poll. */
  reloadAuthority?: () =>
    | { ok: true; fingerprint: string; envelope: HostEnvelope }
    | { ok: false; reason: string };
  /** Invoked when reloadAuthority reports revoked/invalid local authority. */
  onAuthorityRevoked?: (
    observed: readonly ObservedChildShift[],
    reason: string,
  ) => Promise<void>;
  discoverObserved: () => Promise<ObservedChildShift[]>;
  reconcile: (
    desired: readonly unknown[],
    observed: readonly ObservedChildShift[],
  ) => Promise<ObservedShiftReport[]>;
  /** Single-writer Hub roster cache refresh invoked on desired-shift changes and periodic cadence. */
  syncRosters?: (signal?: AbortSignal) => Promise<void>;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  monotonicNow?: () => number;
  random?: () => number;
  pollIntervalMs?: number;
  fallbackSyncIntervalMs?: number;
  /** Minimum interval between periodic roster refreshes when desired shifts have not changed. Defaults to `fallbackSyncIntervalMs`. */
  rosterSyncIntervalMs?: number;
  /** Per-call deadline for Hub HTTP verbs (Issue #300). Default 30_000ms. */
  hubCallTimeoutMs?: number;
  rateLimitBaseMs?: number;
  rateLimitMaxMs?: number;
  out?: (line: string) => void;
  err?: (line: string) => void;
}

export interface HostLoopStatusSnapshot {
  agentId?: string;
  revision: number;
  shifts: ObservedShiftReport[];
}

export interface HostLoop {
  run(): Promise<number>;
  iterate(): Promise<void>;
  stop(): void;
  getStatusSnapshot(): HostLoopStatusSnapshot;
  getBackoffMs(): number;
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    const onAbort = (): void => {
      clearTimeout(timer);
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRateLimitError(error: unknown): error is HubError {
  return error instanceof HubError && error.status === 429;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries: string[] = [];
  for (const key of keys) {
    const entry = obj[key];
    if (entry === undefined) continue;
    entries.push(`${JSON.stringify(key)}:${canonicalJson(entry)}`);
  }
  return `{${entries.join(',')}}`;
}

export function createHostLoop(opts: HostLoopOptions): HostLoop {
  const sleep = opts.sleep ?? defaultSleep;
  const monotonicNow = opts.monotonicNow ?? (() => performance.now());
  const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_HOST_POLL_INTERVAL_MS;
  const fallbackSyncIntervalMs = opts.fallbackSyncIntervalMs ?? DEFAULT_HOST_FALLBACK_SYNC_MS;
  const rosterSyncIntervalMs = opts.rosterSyncIntervalMs ?? fallbackSyncIntervalMs;
  const hubCallTimeoutMs = opts.hubCallTimeoutMs ?? DEFAULT_HOST_HUB_CALL_TIMEOUT_MS;
  const rateLimitBaseMs =
    opts.rateLimitBaseMs ?? Math.max(DEFAULT_HOST_RATE_LIMIT_BASE_MS, pollIntervalMs * 2);
  const rateLimitMaxMs = opts.rateLimitMaxMs ?? DEFAULT_HOST_RATE_LIMIT_MAX_MS;
  const err = opts.err ?? (() => {});

  const stopAbort = new AbortController();
  let stopped = false;

  async function boundedHubCall<T>(
    label: string,
    call: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (stopAbort.signal.aborted) {
      const error = new Error(`${label} aborted`);
      error.name = 'AbortError';
      throw error;
    }
    let onStopAbort: (() => void) | undefined;
    const stopPromise = new Promise<never>((_resolve, reject) => {
      onStopAbort = (): void => {
        const error = new Error(`${label} aborted`);
        error.name = 'AbortError';
        reject(error);
      };
      stopAbort.signal.addEventListener('abort', onStopAbort, { once: true });
    });
    const timed = withHubCallTimeout(
      label,
      (timeoutSignal) => call(AbortSignal.any([timeoutSignal, stopAbort.signal])),
      hubCallTimeoutMs,
    );
    timed.catch(() => undefined);
    try {
      return await Promise.race([timed, stopPromise]);
    } finally {
      if (onStopAbort !== undefined) {
        stopAbort.signal.removeEventListener('abort', onStopAbort);
      }
    }
  }
  let activeEnvelope: HostEnvelope = opts.envelope;
  let lastAuthorityFingerprint: string | undefined;
  let hubDisconnected = false;
  let envelopePosted = false;
  let cursor: number | undefined;
  let needsSync = true;
  let hasSyncedDesired = false;
  let lastDesiredSignature: string | undefined;
  let lastSyncMono = -Infinity;
  let lastRosterSyncMono = -Infinity;
  let lastAgentId: string | undefined;
  let lastRevision = 0;
  let lastReports: ObservedShiftReport[] = [];

  let rateLimitStreak = 0;
  let transientErrorStreak = 0;
  let backoffUntil = 0;

  function computeJitteredPollWaitMs(): number {
    const base = Math.max(0, pollIntervalMs);
    const jitterCap = Math.min(
      DEFAULT_HOST_POLL_MAX_JITTER_MS,
      Math.floor(base * DEFAULT_HOST_POLL_JITTER_FRACTION),
    );
    if (jitterCap <= 0) return base;
    const raw = opts.random ? opts.random() : Math.random();
    const unit = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0;
    return base + Math.floor(unit * jitterCap);
  }

  function applyRateLimitBackoff(error: HubError, op: string): void {
    rateLimitStreak += 1;
    const computed = computeRateLimitBackoffMs({
      attempt: rateLimitStreak,
      baseMs: rateLimitBaseMs,
      maxMs: rateLimitMaxMs,
      retryAfterMs: error.retryAfterMs,
      random: opts.random,
    });
    const delay = Math.min(rateLimitMaxMs, Math.max(0, computed));
    backoffUntil = Math.max(backoffUntil, monotonicNow() + delay);
    err(`host supervisor: ${op} rate-limited (HTTP 429); backing off ${delay}ms`);
  }

  function applyTransientBackoff(error: unknown, op: string): void {
    transientErrorStreak += 1;
    const delay = Math.min(
      fallbackSyncIntervalMs,
      DEFAULT_TRANSIENT_ERROR_BASE_MS * 2 ** Math.min(transientErrorStreak - 1, 6),
    );
    backoffUntil = Math.max(backoffUntil, monotonicNow() + delay);
    err(
      `host supervisor: ${op} failed (${sanitizePortableHostText(errMsg(error))}); backing off ${delay}ms`,
    );
  }

  async function iterate(): Promise<void> {
    if (stopped) return;

    // 0. Reload local HostAuthorityBundle before every startup/reconnect/poll cycle.
    if (opts.reloadAuthority !== undefined) {
      let reloaded:
        | { ok: true; fingerprint: string; envelope: HostEnvelope }
        | { ok: false; reason: string };
      try {
        reloaded = opts.reloadAuthority();
      } catch (error) {
        reloaded = { ok: false, reason: sanitizePortableHostText(errMsg(error)) };
      }
      if (!reloaded.ok) {
        const sanitizedReason = sanitizePortableHostText(reloaded.reason);
        envelopePosted = false;
        needsSync = true;
        lastAuthorityFingerprint = undefined;
        let observed: ObservedChildShift[] = [];
        try {
          observed = await opts.discoverObserved();
        } catch {
          observed = [];
        }
        if (opts.onAuthorityRevoked !== undefined) {
          await opts.onAuthorityRevoked(observed, sanitizedReason);
        }
        err(
          `host supervisor: local authority revoked or invalid (${sanitizedReason}); halted shifts`,
        );
        return;
      }
      activeEnvelope = reloaded.envelope;
      if (lastAuthorityFingerprint !== undefined && reloaded.fingerprint !== lastAuthorityFingerprint) {
        envelopePosted = false;
        needsSync = true;
      }
      lastAuthorityFingerprint = reloaded.fingerprint;
    }

    if (monotonicNow() < backoffUntil) return;

    if (hubDisconnected) {
      envelopePosted = false;
      needsSync = true;
    }

    // 1. Ensure host envelope is posted on startup, drift, and reconnect.
    if (!envelopePosted) {
      if (opts.hub.postHostEnvelope === undefined) {
        throw new Error('hub client does not support postHostEnvelope');
      }
      try {
        const envRes = await boundedHubCall('host postHostEnvelope', (signal) =>
          opts.hub.postHostEnvelope!(activeEnvelope, signal),
        );
        const envAgentId = (envRes as Record<string, unknown>)['agentId'];
        if (typeof envAgentId === 'string' && envAgentId.trim() !== '') {
          lastAgentId = envAgentId.trim();
        }
        envelopePosted = true;
        hubDisconnected = false;
      } catch (error) {
        if (stopped || stopAbort.signal.aborted) return;
        hubDisconnected = true;
        if (isRateLimitError(error)) {
          applyRateLimitBackoff(error, 'postHostEnvelope');
        } else {
          applyTransientBackoff(error, 'postHostEnvelope');
        }
        return;
      }
    }

    if (stopped) return;

    // 2. Poll outbound GET /api/wake (cancellable on SIGINT/SIGTERM via stopAbort.signal).
    let wakeChanged = false;
    let nextCursor = cursor;
    try {
      const wakeRes = await boundedHubCall('host wake', (signal) =>
        opts.hub.wake(cursor, signal),
      );
      if (cursor === undefined || wakeRes.changed || wakeRes.cursor !== cursor) {
        wakeChanged = true;
      }
      nextCursor = wakeRes.cursor;
    } catch (error) {
      if (stopped || stopAbort.signal.aborted) return;
      hubDisconnected = true;
      if (isRateLimitError(error)) {
        applyRateLimitBackoff(error, 'wake');
      } else {
        applyTransientBackoff(error, 'wake');
      }
      return;
    }

    if (stopped) return;

    const nowMono = monotonicNow();
    const fallbackDue = nowMono - lastSyncMono >= fallbackSyncIntervalMs;
    const shouldSync = needsSync || wakeChanged || fallbackDue;

    if (!shouldSync) {
      cursor = nextCursor;
      rateLimitStreak = 0;
      transientErrorStreak = 0;
      return;
    }

    // 3. Fetch desired shifts BEFORE roster sync / local discovery / report_state
    //    so org cursor bumps from unrelated active workflows do not trigger
    //    redundant roster fetches, local socket probes, or state writes.
    if (opts.hub.getDesiredShifts === undefined) {
      throw new Error('hub client does not support getDesiredShifts');
    }
    let desiredShifts: readonly unknown[];
    let desiredRevision: number;
    try {
      const response = await boundedHubCall('host getDesiredShifts', (signal) =>
        opts.hub.getDesiredShifts!(signal),
      );
      if (typeof response.agentId === 'string' && response.agentId.trim() !== '') {
        lastAgentId = response.agentId.trim();
      }
      desiredShifts = response.shifts;
      desiredRevision = response.revision;
    } catch (error) {
      if (stopped || stopAbort.signal.aborted) return;
      hubDisconnected = true;
      needsSync = true;
      if (isRateLimitError(error)) {
        applyRateLimitBackoff(error, 'getDesiredShifts');
      } else {
        applyTransientBackoff(error, 'getDesiredShifts');
      }
      return;
    }

    if (stopped) return;

    const desiredSignature = canonicalJson({ revision: desiredRevision, shifts: desiredShifts });
    const desiredChanged =
      !hasSyncedDesired ||
      desiredRevision !== lastRevision ||
      desiredSignature !== lastDesiredSignature;
    const hasErrorReport = lastReports.some((report) => report.observedState === 'error');
    const needFullReconcile = desiredChanged || needsSync || fallbackDue || hasErrorReport;
    const rosterSyncDue = monotonicNow() - lastRosterSyncMono >= rosterSyncIntervalMs;
    const shouldSyncRosters =
      opts.syncRosters !== undefined &&
      (desiredChanged || needsSync || rosterSyncDue);

    // 4. Refresh Hub roster cache (single writer) only on desired-shift changes,
    //    pending recovery, or periodic cadence.
    if (shouldSyncRosters) {
      try {
        await opts.syncRosters!(stopAbort.signal);
        lastRosterSyncMono = monotonicNow();
      } catch (error) {
        if (stopped || stopAbort.signal.aborted) return;
        if (isRateLimitError(error)) {
          needsSync = true;
          applyRateLimitBackoff(error, 'syncRosters');
          return;
        }
        // Non-429 roster refresh failure degrades gracefully so desired-shift
        // reconciliation still proceeds with machine/cached layers. Stamp the
        // cadence so a broken roster endpoint does not hammer on every tick.
        lastRosterSyncMono = monotonicNow();
        err(`host supervisor: roster sync failed (${errMsg(error)}); continuing`);
      }
    }

    if (stopped) return;

    // Unrelated workflow cursor bump: desired shifts unchanged and fallback
    // reconciliation not due yet — advance cursor without redundant work.
    if (!needFullReconcile) {
      cursor = nextCursor;
      rateLimitStreak = 0;
      transientErrorStreak = 0;
      return;
    }

    // 5. Discover observed child shifts, validate & reconcile, report observed state.
    let observed: ObservedChildShift[];
    try {
      observed = await opts.discoverObserved();
    } catch (error) {
      if (stopped || stopAbort.signal.aborted) return;
      hubDisconnected = true;
      needsSync = true;
      applyTransientBackoff(error, 'discoverObserved');
      return;
    }

    if (stopped) return;

    const reports = await opts.reconcile(desiredShifts, observed);
    hasSyncedDesired = true;
    lastDesiredSignature = desiredSignature;
    lastRevision = desiredRevision;
    lastReports = reports;
    lastSyncMono = monotonicNow();
    needsSync = false;
    cursor = nextCursor;

    let reportRateLimited = false;
    if (opts.hub.reportHostState !== undefined) {
      try {
        await boundedHubCall('host reportHostState', (signal) =>
          opts.hub.reportHostState!({ shifts: reports }, signal),
        );
      } catch (error) {
        if (stopped || stopAbort.signal.aborted) return;
        if (isRateLimitError(error)) {
          reportRateLimited = true;
          applyRateLimitBackoff(error, 'reportHostState');
        } else {
          err(`host supervisor: reportHostState failed (${errMsg(error)}); continuing`);
        }
      }
    }

    if (!reportRateLimited) {
      rateLimitStreak = 0;
    }
    transientErrorStreak = 0;
  }

  async function run(): Promise<number> {
    for (;;) {
      if (stopped) return 0;
      await iterate();
      if (stopped) return 0;
      const waitMs = Math.max(computeJitteredPollWaitMs(), backoffUntil - monotonicNow());
      try {
        await sleep(waitMs, stopAbort.signal);
      } catch (error) {
        if (stopAbort.signal.aborted && error instanceof Error && error.name === 'AbortError') {
          return 0;
        }
        throw error;
      }
    }
  }

  function stop(): void {
    stopped = true;
    stopAbort.abort();
  }

  return {
    run,
    iterate,
    stop,
    getStatusSnapshot: () => ({
      ...(lastAgentId !== undefined ? { agentId: lastAgentId } : {}),
      revision: lastRevision,
      shifts: lastReports.map((r) => ({ ...r })),
    }),
    getBackoffMs: () => Math.max(0, backoffUntil - monotonicNow()),
  };
}
