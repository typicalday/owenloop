/**
 * Outbound-only Standing Host Supervisor loop.
 *
 * Startup:
 *  1. Posts the frozen host policy envelope (`POST /api/host/envelope`).
 *  2. Loops on `GET /api/wake` (outbound only): on bootstrap, wake cursor
 *     change, or 60-second fallback poll, refreshes the Hub roster cache
 *     (single writer on the machine), fetches `GET /api/host/desired_shifts`,
 *     validates & reconciles child shifts, and reports observed state via
 *     `POST /api/host/report_state`.
 *  3. HTTP 429 triggers exponential backoff honoring `Retry-After` (capped at
 *     5 minutes). Hub outages retain the last known desired state and back off
 *     without widening policy or disrupting running child shifts.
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
import type { ObservedChildShift } from './reconciler.ts';

export const DEFAULT_HOST_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_HOST_FALLBACK_SYNC_MS = 60_000;
export const DEFAULT_HOST_RATE_LIMIT_BASE_MS = 2_000;
export const DEFAULT_HOST_RATE_LIMIT_MAX_MS = 5 * 60_000;
export const DEFAULT_HOST_HUB_CALL_TIMEOUT_MS = DEFAULT_HUB_CALL_TIMEOUT_MS;
const DEFAULT_TRANSIENT_ERROR_BASE_MS = 2_000;

export interface HostLoopOptions {
  hub: HubClient;
  envelope: HostEnvelope;
  discoverObserved: () => Promise<ObservedChildShift[]>;
  reconcile: (
    desired: readonly unknown[],
    observed: readonly ObservedChildShift[],
  ) => Promise<ObservedShiftReport[]>;
  /** Single-writer Hub roster cache refresh invoked on wake cursor changes. */
  syncRosters?: (signal?: AbortSignal) => Promise<void>;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  monotonicNow?: () => number;
  random?: () => number;
  pollIntervalMs?: number;
  fallbackSyncIntervalMs?: number;
  /** Per-call deadline for Hub HTTP verbs (Issue #300). Default 30_000ms. */
  hubCallTimeoutMs?: number;
  rateLimitBaseMs?: number;
  rateLimitMaxMs?: number;
  out?: (line: string) => void;
  err?: (line: string) => void;
}

export interface HostLoopStatusSnapshot {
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

export function createHostLoop(opts: HostLoopOptions): HostLoop {
  const sleep = opts.sleep ?? defaultSleep;
  const monotonicNow = opts.monotonicNow ?? (() => performance.now());
  const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_HOST_POLL_INTERVAL_MS;
  const fallbackSyncIntervalMs = opts.fallbackSyncIntervalMs ?? DEFAULT_HOST_FALLBACK_SYNC_MS;
  const hubCallTimeoutMs = opts.hubCallTimeoutMs ?? DEFAULT_HOST_HUB_CALL_TIMEOUT_MS;
  const rateLimitBaseMs = opts.rateLimitBaseMs ?? DEFAULT_HOST_RATE_LIMIT_BASE_MS;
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
  let envelopePosted = false;
  let cursor: number | undefined;
  let needsSync = true;
  let lastSyncMono = -Infinity;
  let lastRevision = 0;
  let lastReports: ObservedShiftReport[] = [];

  let rateLimitStreak = 0;
  let transientErrorStreak = 0;
  let backoffUntil = 0;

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
    err(`host supervisor: ${op} failed (${errMsg(error)}); backing off ${delay}ms`);
  }

  async function iterate(): Promise<void> {
    if (stopped) return;
    if (monotonicNow() < backoffUntil) return;

    // 1. Ensure host envelope is posted once at startup (retry on transient/429 error).
    if (!envelopePosted) {
      if (opts.hub.postHostEnvelope === undefined) {
        throw new Error('hub client does not support postHostEnvelope');
      }
      try {
        await boundedHubCall('host postHostEnvelope', (signal) =>
          opts.hub.postHostEnvelope!(opts.envelope, signal),
        );
        envelopePosted = true;
        rateLimitStreak = 0;
        transientErrorStreak = 0;
      } catch (error) {
        if (stopped || stopAbort.signal.aborted) return;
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
      rateLimitStreak = 0;
      transientErrorStreak = 0;
      if (cursor === undefined || wakeRes.changed || wakeRes.cursor !== cursor) {
        wakeChanged = true;
      }
      nextCursor = wakeRes.cursor;
    } catch (error) {
      if (stopped || stopAbort.signal.aborted) return;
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
      return;
    }

    // 3. Refresh Hub roster cache (single writer) on bootstrap or wake change.
    if (opts.syncRosters !== undefined && (wakeChanged || needsSync)) {
      try {
        await opts.syncRosters(stopAbort.signal);
        rateLimitStreak = 0;
      } catch (error) {
        if (stopped || stopAbort.signal.aborted) return;
        if (isRateLimitError(error)) {
          needsSync = true;
          applyRateLimitBackoff(error, 'syncRosters');
          return;
        }
        // Non-429 roster refresh failure degrades gracefully so desired-shift
        // reconciliation still proceeds with machine/cached layers.
        err(`host supervisor: roster sync failed (${errMsg(error)}); continuing`);
      }
    }

    if (stopped) return;

    // 4. Fetch desired shifts, validate & reconcile, report observed state.
    if (opts.hub.getDesiredShifts === undefined) {
      throw new Error('hub client does not support getDesiredShifts');
    }
    let desiredShifts: readonly unknown[];
    let desiredRevision: number;
    try {
      const response = await boundedHubCall('host getDesiredShifts', (signal) =>
        opts.hub.getDesiredShifts!(signal),
      );
      desiredShifts = response.shifts;
      desiredRevision = response.revision;
      rateLimitStreak = 0;
      transientErrorStreak = 0;
    } catch (error) {
      if (stopped || stopAbort.signal.aborted) return;
      needsSync = true;
      if (isRateLimitError(error)) {
        applyRateLimitBackoff(error, 'getDesiredShifts');
      } else {
        applyTransientBackoff(error, 'getDesiredShifts');
      }
      return;
    }

    if (stopped) return;

    let observed: ObservedChildShift[];
    try {
      observed = await opts.discoverObserved();
    } catch (error) {
      if (stopped || stopAbort.signal.aborted) return;
      needsSync = true;
      applyTransientBackoff(error, 'discoverObserved');
      return;
    }

    if (stopped) return;

    const reports = await opts.reconcile(desiredShifts, observed);
    lastRevision = desiredRevision;
    lastReports = reports;
    lastSyncMono = monotonicNow();
    needsSync = false;
    cursor = nextCursor;

    if (opts.hub.reportHostState !== undefined) {
      try {
        await boundedHubCall('host reportHostState', (signal) =>
          opts.hub.reportHostState!({ shifts: reports }, signal),
        );
        rateLimitStreak = 0;
      } catch (error) {
        if (stopped || stopAbort.signal.aborted) return;
        if (isRateLimitError(error)) {
          applyRateLimitBackoff(error, 'reportHostState');
        } else {
          err(`host supervisor: reportHostState failed (${errMsg(error)}); continuing`);
        }
      }
    }
  }

  async function run(): Promise<number> {
    for (;;) {
      if (stopped) return 0;
      await iterate();
      if (stopped) return 0;
      const waitMs = Math.max(pollIntervalMs, backoffUntil - monotonicNow());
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
      revision: lastRevision,
      shifts: lastReports.map((r) => ({ ...r })),
    }),
    getBackoffMs: () => Math.max(0, backoffUntil - monotonicNow()),
  };
}
