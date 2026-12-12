/**
 * Shared 429 rate-limit backoff policy with exponential growth and positive
 * jitter. Keeps shift polling, worker lease loops, and MCP hub calls from
 * thundering-herding on fixed-window rollovers while strictly honoring server
 * `Retry-After` headers.
 */

const MAX_TIMER_MS = 2_147_483_647;
const DEFAULT_JITTER_FRACTION = 0.2;
const DEFAULT_MAX_JITTER_MS = 5_000;

export interface RateLimitBackoffOptions {
  /** 1-indexed consecutive 429 streak (1 for first 429, 2 for second, ...). */
  attempt: number;
  /** Base exponential delay in ms when `retryAfterMs` is absent or smaller. */
  baseMs: number;
  /** Cap for exponential growth in ms (never shortens an explicit `retryAfterMs`). */
  maxMs: number;
  /** Server-supplied `Retry-After` delay in ms, if present. */
  retryAfterMs?: number;
  /** Positive jitter fraction applied to the floor delay (default 0.2). */
  jitterFraction?: number;
  /** Upper bound on added positive jitter in ms (default 5_000). */
  maxJitterMs?: number;
  /** Random source in [0, 1). Default `Math.random`. */
  random?: () => number;
}

/**
 * Parse an HTTP `Retry-After` header (delta-seconds or HTTP-date) into ms.
 * Returns `undefined` when absent or unparseable.
 */
export function parseRetryAfterHeaderMs(raw: string | null | undefined, now = Date.now()): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1_000);
  const at = Date.parse(trimmed);
  if (!Number.isFinite(at)) return undefined;
  return Math.max(0, at - now);
}

/**
 * Compute the delay before retrying after HTTP 429:
 * - An explicit `retryAfterMs === 0` returns `0` immediately.
 * - Otherwise takes `max(min(maxMs, baseMs * 2^(attempt - 1)), retryAfterMs ?? 0)`
 *   plus positive jitter in `[0, min(maxJitterMs, floor * jitterFraction)]` so
 *   synchronized workers never wake on the exact same millisecond at a fixed
 *   window boundary, while never retrying earlier than `Retry-After`.
 */
export function computeRateLimitBackoffMs(opts: RateLimitBackoffOptions): number {
  if (opts.retryAfterMs === 0) return 0;

  const attempt = Math.max(1, Math.floor(opts.attempt));
  const baseMs = Math.max(0, opts.baseMs);
  const maxMs = Math.max(baseMs, opts.maxMs);
  const expDelay = Math.min(maxMs, baseMs * 2 ** (attempt - 1));
  const retryAfter = opts.retryAfterMs !== undefined && Number.isFinite(opts.retryAfterMs) && opts.retryAfterMs > 0
    ? opts.retryAfterMs
    : 0;
  const floor = Math.max(expDelay, retryAfter);
  if (floor <= 0) return 0;

  const jitterFraction = opts.jitterFraction ?? DEFAULT_JITTER_FRACTION;
  const maxJitterMs = opts.maxJitterMs ?? DEFAULT_MAX_JITTER_MS;
  const jitterCap = Math.min(Math.max(0, maxJitterMs), Math.floor(floor * Math.max(0, jitterFraction)));
  const r = opts.random ? opts.random() : Math.random();
  const unit = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0;
  const jitter = jitterCap > 0 ? Math.floor(unit * jitterCap) : 0;

  return Math.min(MAX_TIMER_MS, Math.ceil(floor + jitter));
}
