/**
 * Machine-local quota snapshots, atomic cache persistence, and opt-in
 * quota-aware candidate selection.
 *
 * VENDOR-NEUTRAL BY CONSTRUCTION: this module never names any harness vendor.
 * Adapters supply normalized `(harness, pool)` snapshots via optional
 * `probeQuota()` / `quotaPoolForModel()` hooks and live `rate_limit` events.
 *
 * FAIL-OPEN STANCE: missing, unreadable, corrupt, or stale cache data never
 * blocks dispatch — selection falls back cleanly to static roster order.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { owenloopConfigDir } from '../../../../src/config-dir.ts';
import { writeFileAtomic } from '../../../../src/hub.ts';
import { acquireFileLockSync, releaseFileLock, type FileLockHandle } from '../../../../src/lock.ts';
import type { RosterCandidate, SelectionOutcome } from '../agent/capability-model.ts';
import { selectCandidate } from '../agent/capability-model.ts';

/** Remaining capacity within one rolling or calendar quota window. */
export interface QuotaWindow {
  /** Fraction of quota remaining in `[0, 1]` (0 = exhausted, 1 = full). */
  remainingFraction: number;
  /** Epoch milliseconds when this window resets, when reported. */
  resetsAt?: number;
  /** Total window length in milliseconds (for example 5h or 7d), when known. */
  windowMs?: number;
}

export type QuotaPoolStatus = 'ok' | 'warning' | 'exhausted' | 'auth-error' | 'unavailable';

export type QuotaObservationSource = 'probe' | 'live-event' | 'cooldown';

/** Normalized quota state for one `(harness, pool)` bucket on this machine. */
export interface QuotaPoolSnapshot {
  harness: string;
  pool: string;
  status: QuotaPoolStatus;
  /** Short rolling burst window (typically 5 hours). */
  shortWindow?: QuotaWindow;
  /** Longer sustained window (typically 7 days / weekly). */
  longWindow?: QuotaWindow;
  /** Epoch ms when this snapshot was observed. */
  observedAt: number;
  source: QuotaObservationSource;
  /** Explicit cooldown deadline (epoch ms) from a rate-limit rejection or 429. */
  cooldownUntil?: number;
  /** Short non-secret diagnostic string. */
  detail?: string;
}

export interface QuotaCacheFile {
  version: 1;
  pools: Record<string, QuotaPoolSnapshot>;
}

export type CandidateSelectionPolicy = 'first-available' | 'quota-fallback' | 'quota-balanced';

/**
 * Per-pool override inside `candidateSelection.pools`.
 * Keys use `<harness>/<pool>` (matching `owenloop quota` output), `<harness>::<pool>`,
 * or a bare `<harness>` name as a harness-wide default.
 */
export interface PoolQuotaPolicy {
  /** Override minimum 5-hour remaining fraction `[0, 1]` for this pool. */
  min5hRemaining?: number;
  /** Override minimum weekly remaining fraction `[0, 1]` for this pool. */
  minWeeklyRemaining?: number;
  /**
   * Non-negative ms before the weekly reset when `minWeeklyRemaining` relaxes
   * to `0` so expiring weekly quota can be burned down instead of wasted.
   */
  weeklyBurnDownMs?: number;
  /**
   * Non-negative ms before the 5-hour reset when `min5hRemaining` relaxes to
   * `0` so expiring 5-hour headroom can be burned down before reset.
   */
  shortBurnDownMs?: number;
  /**
   * Optional priority tier (lower runs first). Pools sharing the lowest active
   * priority compete by roster order (`quota-fallback`) or score (`quota-balanced`);
   * pools without an explicit priority follow after prioritized pools.
   */
  priority?: number;
  /**
   * Positive preference multiplier (default `1`) applied to `quota-balanced`
   * scoring so larger or cheaper plans can be favored over smaller ones.
   */
  weight?: number;
}

export interface ResolvedPoolQuotaPolicy {
  min5hRemaining: number;
  minWeeklyRemaining: number;
  weeklyBurnDownMs: number;
  shortBurnDownMs: number;
  priority?: number;
  weight: number;
  hasOverride: boolean;
}

export interface CandidateSelectionConfig {
  policy?: CandidateSelectionPolicy;
  min5hRemaining?: number;
  minWeeklyRemaining?: number;
  weeklyBurnDownMs?: number;
  shortBurnDownMs?: number;
  hysteresis?: number;
  staleAfterMs?: number;
  probeIntervalMs?: number;
  cooldownMs?: number;
  pools?: Record<string, PoolQuotaPolicy>;
}

export interface ResolvedCandidateSelectionConfig {
  policy: CandidateSelectionPolicy;
  min5hRemaining: number;
  minWeeklyRemaining: number;
  weeklyBurnDownMs: number;
  shortBurnDownMs: number;
  hysteresis: number;
  staleAfterMs: number;
  probeIntervalMs: number;
  cooldownMs: number;
  pools: Readonly<Record<string, PoolQuotaPolicy>>;
}

export const DEFAULT_SHORT_WINDOW_MS = 5 * 60 * 60 * 1_000;
export const DEFAULT_LONG_WINDOW_MS = 7 * 24 * 60 * 60 * 1_000;
export const DEFAULT_WEEKLY_BURN_DOWN_MS = 12 * 60 * 60 * 1_000;
export const DEFAULT_SHORT_BURN_DOWN_MS = 30 * 60 * 1_000;

const EMPTY_POOL_POLICIES: Readonly<Record<string, PoolQuotaPolicy>> = Object.freeze(
  Object.create(null) as Record<string, PoolQuotaPolicy>,
);

export const DEFAULT_CANDIDATE_SELECTION: ResolvedCandidateSelectionConfig = Object.freeze({
  policy: 'first-available',
  min5hRemaining: 0.10,
  minWeeklyRemaining: 0.05,
  weeklyBurnDownMs: DEFAULT_WEEKLY_BURN_DOWN_MS,
  shortBurnDownMs: DEFAULT_SHORT_BURN_DOWN_MS,
  hysteresis: 0.10,
  staleAfterMs: 15 * 60_000,
  probeIntervalMs: 5 * 60_000,
  cooldownMs: 5 * 60_000,
  pools: EMPTY_POOL_POLICIES,
});

export function resolveCandidateSelectionConfig(
  raw?: CandidateSelectionConfig,
): ResolvedCandidateSelectionConfig {
  const pools = Object.create(null) as Record<string, PoolQuotaPolicy>;
  if (raw?.pools !== undefined) {
    for (const [k, v] of Object.entries(raw.pools)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (v !== undefined) pools[k] = { ...v };
    }
  }
  return {
    policy: raw?.policy ?? DEFAULT_CANDIDATE_SELECTION.policy,
    min5hRemaining: raw?.min5hRemaining ?? DEFAULT_CANDIDATE_SELECTION.min5hRemaining,
    minWeeklyRemaining: raw?.minWeeklyRemaining ?? DEFAULT_CANDIDATE_SELECTION.minWeeklyRemaining,
    weeklyBurnDownMs: raw?.weeklyBurnDownMs ?? DEFAULT_CANDIDATE_SELECTION.weeklyBurnDownMs,
    shortBurnDownMs: raw?.shortBurnDownMs ?? DEFAULT_CANDIDATE_SELECTION.shortBurnDownMs,
    hysteresis: raw?.hysteresis ?? DEFAULT_CANDIDATE_SELECTION.hysteresis,
    staleAfterMs: raw?.staleAfterMs ?? DEFAULT_CANDIDATE_SELECTION.staleAfterMs,
    probeIntervalMs: raw?.probeIntervalMs ?? DEFAULT_CANDIDATE_SELECTION.probeIntervalMs,
    cooldownMs: raw?.cooldownMs ?? DEFAULT_CANDIDATE_SELECTION.cooldownMs,
    pools,
  };
}

/**
 * Resolve effective reserve thresholds, burn-down windows, priority tier, and
 * weight for one `(harness, pool)` pair by merging `<harness>/<pool>` (or
 * `<harness>::<pool>`) over `<harness>` over top-level `candidateSelection`
 * defaults.
 */
export function resolvePoolQuotaPolicy(
  config: ResolvedCandidateSelectionConfig,
  harness: string,
  pool: string,
): ResolvedPoolQuotaPolicy {
  const bySlash = config.pools[`${harness}/${pool}`];
  const byColon = config.pools[quotaPoolKey(harness, pool)];
  const byHarness = config.pools[harness];
  const specific = bySlash ?? byColon;
  const hasOverride = specific !== undefined || byHarness !== undefined;
  const priority = specific?.priority ?? byHarness?.priority;
  return {
    min5hRemaining: specific?.min5hRemaining ?? byHarness?.min5hRemaining ?? config.min5hRemaining,
    minWeeklyRemaining: specific?.minWeeklyRemaining ?? byHarness?.minWeeklyRemaining ?? config.minWeeklyRemaining,
    weeklyBurnDownMs: specific?.weeklyBurnDownMs ?? byHarness?.weeklyBurnDownMs ?? config.weeklyBurnDownMs,
    shortBurnDownMs: specific?.shortBurnDownMs ?? byHarness?.shortBurnDownMs ?? config.shortBurnDownMs,
    ...(priority !== undefined ? { priority } : {}),
    weight: specific?.weight ?? byHarness?.weight ?? 1,
    hasOverride,
  };
}

export function quotaPoolKey(harness: string, pool: string): string {
  return `${harness}::${pool}`;
}

export function clampFraction(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

export function quotaCachePath(env: Record<string, string | undefined>): string {
  return join(owenloopConfigDir(env), 'quota-cache.json');
}

function emptyCache(): QuotaCacheFile {
  return { version: 1, pools: Object.create(null) as Record<string, QuotaPoolSnapshot> };
}

function isQuotaWindow(raw: unknown): raw is QuotaWindow {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (typeof obj['remainingFraction'] !== 'number' || !Number.isFinite(obj['remainingFraction'])) {
    return false;
  }
  if (obj['resetsAt'] !== undefined && (typeof obj['resetsAt'] !== 'number' || !Number.isFinite(obj['resetsAt']))) {
    return false;
  }
  if (obj['windowMs'] !== undefined && (typeof obj['windowMs'] !== 'number' || !Number.isFinite(obj['windowMs']))) {
    return false;
  }
  return true;
}

const VALID_STATUSES = new Set<string>(['ok', 'warning', 'exhausted', 'auth-error', 'unavailable']);
const VALID_SOURCES = new Set<string>(['probe', 'live-event', 'cooldown']);

function isQuotaPoolSnapshot(raw: unknown): raw is QuotaPoolSnapshot {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (typeof obj['harness'] !== 'string' || obj['harness'].trim() === '') return false;
  if (typeof obj['pool'] !== 'string' || obj['pool'].trim() === '') return false;
  if (typeof obj['status'] !== 'string' || !VALID_STATUSES.has(obj['status'])) return false;
  if (typeof obj['observedAt'] !== 'number' || !Number.isFinite(obj['observedAt'])) return false;
  if (typeof obj['source'] !== 'string' || !VALID_SOURCES.has(obj['source'])) return false;
  if (obj['shortWindow'] !== undefined && !isQuotaWindow(obj['shortWindow'])) return false;
  if (obj['longWindow'] !== undefined && !isQuotaWindow(obj['longWindow'])) return false;
  if (obj['cooldownUntil'] !== undefined && (typeof obj['cooldownUntil'] !== 'number' || !Number.isFinite(obj['cooldownUntil']))) {
    return false;
  }
  if (obj['detail'] !== undefined && typeof obj['detail'] !== 'string') return false;
  return true;
}

/** Drop a window whose reset time has already passed. */
function activeWindow(win: QuotaWindow | undefined, now: number): QuotaWindow | undefined {
  if (win === undefined) return undefined;
  if (win.resetsAt !== undefined && win.resetsAt <= now) return undefined;
  return win;
}

/**
 * Read the local quota cache file. Missing, unreadable, or corrupt files return
 * an empty cache so quota reads always fail open.
 */
export function readQuotaCache(path: string): QuotaCacheFile {
  if (!existsSync(path)) return emptyCache();
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return emptyCache();
    const obj = parsed as Record<string, unknown>;
    if (obj['version'] !== 1 || typeof obj['pools'] !== 'object' || obj['pools'] === null || Array.isArray(obj['pools'])) {
      return emptyCache();
    }
    const pools = Object.create(null) as Record<string, QuotaPoolSnapshot>;
    for (const [key, entry] of Object.entries(obj['pools'] as Record<string, unknown>)) {
      if (isQuotaPoolSnapshot(entry)) pools[key] = entry;
    }
    return { version: 1, pools };
  } catch {
    return emptyCache();
  }
}

function mergeTwoSnapshots(
  existing: QuotaPoolSnapshot | undefined,
  incoming: QuotaPoolSnapshot,
  now: number,
): QuotaPoolSnapshot {
  const incShort = activeWindow(incoming.shortWindow, now);
  const incLong = activeWindow(incoming.longWindow, now);

  if (existing === undefined) {
    return {
      harness: incoming.harness,
      pool: incoming.pool,
      status: incoming.status,
      ...(incShort !== undefined ? { shortWindow: incShort } : {}),
      ...(incLong !== undefined ? { longWindow: incLong } : {}),
      observedAt: incoming.observedAt,
      source: incoming.source,
      ...(incoming.cooldownUntil !== undefined && incoming.cooldownUntil > now
        ? { cooldownUntil: incoming.cooldownUntil }
        : {}),
      ...(incoming.detail !== undefined ? { detail: incoming.detail } : {}),
    };
  }
  if (incoming.observedAt < existing.observedAt) return existing;

  // Carry forward partial windows from `existing` ONLY when they have not yet
  // reset (`resetsAt > now`) and `existing` is not older than the window itself.
  const existingShortFresh =
    now - existing.observedAt < (existing.shortWindow?.windowMs ?? DEFAULT_SHORT_WINDOW_MS)
      ? activeWindow(existing.shortWindow, now)
      : undefined;
  const existingLongFresh =
    now - existing.observedAt < (existing.longWindow?.windowMs ?? DEFAULT_LONG_WINDOW_MS)
      ? activeWindow(existing.longWindow, now)
      : undefined;

  const shortWindow = incShort ?? existingShortFresh;
  const longWindow = incLong ?? existingLongFresh;

  // Preserve an active inference cooldown (`cooldownUntil > now`) across probes
  // so a background usage poll showing weekly headroom cannot wipe an active
  // 429 / overloaded cooldown before it expires. Clear an older `auth-error`
  // cooldown immediately when a healthy live event or probe arrives.
  const clearAuthCooldown =
    existing.status === 'auth-error' && incoming.source !== 'cooldown' && incoming.status !== 'auth-error';
  const activeExistingCooldown =
    !clearAuthCooldown && existing.cooldownUntil !== undefined && existing.cooldownUntil > now
      ? existing.cooldownUntil
      : undefined;
  const incomingCooldown =
    incoming.cooldownUntil !== undefined && incoming.cooldownUntil > now ? incoming.cooldownUntil : undefined;
  const cooldownUntil =
    incomingCooldown !== undefined && activeExistingCooldown !== undefined
      ? Math.max(incomingCooldown, activeExistingCooldown)
      : incomingCooldown ?? activeExistingCooldown;

  return {
    harness: incoming.harness,
    pool: incoming.pool,
    status: incoming.status,
    ...(shortWindow !== undefined ? { shortWindow } : {}),
    ...(longWindow !== undefined ? { longWindow } : {}),
    observedAt: incoming.observedAt,
    source: incoming.source,
    ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
    ...(incoming.detail !== undefined ? { detail: incoming.detail } : {}),
  };
}

/**
 * Atomically merge one or more pool snapshots into the local quota cache under
 * a short-bounded advisory lock so concurrent shift probes and workers do not
 * clobber each other's updates.
 */
export function mergeQuotaSnapshots(
  path: string,
  snapshots: readonly QuotaPoolSnapshot[],
  now = Date.now(),
): QuotaCacheFile {
  if (snapshots.length === 0) return readQuotaCache(path);
  mkdirSync(dirname(path), { recursive: true });
  let lock: FileLockHandle | undefined;
  try {
    lock = acquireFileLockSync(`${path}.lock`, {
      waitMs: 1_000,
      label: 'owenloop quota cache update',
    });
  } catch {
    // Advisory cache lock fails open so a stalled lock never wedges dispatch.
  }
  try {
    const current = readQuotaCache(path);
    const merged = Object.create(null) as Record<string, QuotaPoolSnapshot>;
    for (const [k, v] of Object.entries(current.pools)) {
      merged[k] = v;
    }
    for (const snap of snapshots) {
      const key = quotaPoolKey(snap.harness, snap.pool);
      merged[key] = mergeTwoSnapshots(merged[key], snap, now);
      // When a healthy probe or live event succeeds for any pool on a harness,
      // clear any older harness-level `default` auth-error so re-authentication
      // takes effect immediately instead of poisoning pools until cooldown expires.
      if (snap.source !== 'cooldown' && snap.status !== 'auth-error' && snap.pool !== 'default') {
        const defaultKey = quotaPoolKey(snap.harness, 'default');
        const defaultEntry = merged[defaultKey];
        if (defaultEntry?.status === 'auth-error' && defaultEntry.observedAt <= snap.observedAt) {
          delete merged[defaultKey];
        }
      }
    }
    const next: QuotaCacheFile = { version: 1, pools: merged };
    writeFileAtomic(path, `${JSON.stringify(next, null, 2)}\n`);
    return next;
  } finally {
    if (lock !== undefined) releaseFileLock(lock);
  }
}

/** Record an explicit cooldown for a `(harness, pool)` after rate limiting or exhaustion. */
export function recordPoolCooldown(
  path: string,
  harness: string,
  pool: string,
  untilMs: number,
  detail: string,
  now = Date.now(),
): QuotaCacheFile {
  const snap: QuotaPoolSnapshot = {
    harness,
    pool,
    status: 'exhausted',
    observedAt: now,
    source: 'cooldown',
    cooldownUntil: untilMs,
    detail,
  };
  return mergeQuotaSnapshots(path, [snap], now);
}

/** Best-effort detection of rate-limit / quota exhaustion messages from adapter failures. */
export function isQuotaOrRateLimitError(message: string): boolean {
  return /\b429\b|rate[ _-]?limit|too many requests|quota exceeded|usage limit|(?:quota|credit|usage|limit|capacity|token)[ _-]?exhausted|resource_exhausted|overloaded/i.test(
    message,
  );
}

/**
 * Detect provider authentication errors from adapter failure text so an
 * unauthenticated harness is immediately hard-gated in the local quota cache
 * instead of looping retries.
 */
export function isAuthError(message: string): boolean {
  return /authentication_failed|oauth_org_not_allowed|authentication\s+fail|not\s+logged\s+in|please\s+run\s+\/login|invalid[_\s-]?api[_\s-]?key|\bunauthorized\b|re-?authenticate/i.test(
    message,
  );
}

export const DEFAULT_AUTH_ERROR_COOLDOWN_MS = 30 * 60_000;

/**
 * Record a harness-wide `auth-error` snapshot in the local quota cache so
 * subsequent candidate selections hard-gate this harness until re-authenticated.
 */
export function recordPoolAuthError(
  path: string,
  harness: string,
  detail: string,
  now = Date.now(),
  cooldownMs = DEFAULT_AUTH_ERROR_COOLDOWN_MS,
): QuotaCacheFile {
  return mergeQuotaSnapshots(
    path,
    [
      {
        harness,
        pool: 'default',
        status: 'auth-error',
        observedAt: now,
        source: 'cooldown',
        cooldownUntil: now + Math.max(60_000, cooldownMs),
        detail: detail.slice(0, 200),
      },
    ],
    now,
  );
}

/** Look up the freshest relevant snapshot(s) for `(harness, pool)` in a cache. */
export function lookupPoolSnapshots(
  cache: QuotaCacheFile,
  harness: string,
  pool: string,
): { exact?: QuotaPoolSnapshot; shared?: QuotaPoolSnapshot } {
  const exact = cache.pools[quotaPoolKey(harness, pool)];
  const shared = pool !== 'default' ? cache.pools[quotaPoolKey(harness, 'default')] : undefined;
  return {
    ...(exact !== undefined ? { exact } : {}),
    ...(shared !== undefined ? { shared } : {}),
  };
}

export interface CandidateEvaluation {
  candidate: RosterCandidate;
  index: number;
  pool: string;
  installed: boolean;
  eligible: boolean;
  stale: boolean;
  score: number;
  priority?: number;
  gateKind?: 'soft' | 'hard';
  gatedReason?: string;
  snapshot?: QuotaPoolSnapshot;
}

export interface QuotaSelectionDecision {
  outcome: SelectionOutcome;
  policy: CandidateSelectionPolicy;
  reason: string;
  allGated: boolean;
  evaluations: readonly CandidateEvaluation[];
}

function hasActiveExhaustedWindow(snap: QuotaPoolSnapshot, now: number): boolean {
  const shortWin = activeWindow(snap.shortWindow, now);
  const longWin = activeWindow(snap.longWindow, now);
  return (
    (shortWin !== undefined &&
      shortWin.remainingFraction <= 0 &&
      shortWin.resetsAt !== undefined &&
      shortWin.resetsAt > now) ||
    (longWin !== undefined &&
      longWin.remainingFraction <= 0 &&
      longWin.resetsAt !== undefined &&
      longWin.resetsAt > now)
  );
}

function effectiveSnapshot(
  cache: QuotaCacheFile,
  harness: string,
  pool: string,
  now: number,
  staleAfterMs: number,
): { snapshot?: QuotaPoolSnapshot; stale: boolean } {
  const { exact, shared } = lookupPoolSnapshots(cache, harness, pool);
  const freshExact =
    exact !== undefined &&
    (now - exact.observedAt <= staleAfterMs ||
      (exact.cooldownUntil !== undefined && exact.cooldownUntil > now) ||
      hasActiveExhaustedWindow(exact, now))
      ? exact
      : undefined;
  const freshShared =
    shared !== undefined &&
    (now - shared.observedAt <= staleAfterMs ||
      (shared.cooldownUntil !== undefined && shared.cooldownUntil > now) ||
      hasActiveExhaustedWindow(shared, now))
      ? shared
      : undefined;

  if (freshExact === undefined && freshShared === undefined) {
    const staleSnap = exact ?? shared;
    return staleSnap !== undefined ? { snapshot: staleSnap, stale: true } : { stale: true };
  }
  if (freshExact !== undefined && freshShared === undefined) return { snapshot: freshExact, stale: false };
  if (freshExact === undefined && freshShared !== undefined) return { snapshot: freshShared, stale: false };

  // Combine model-specific pool with shared harness-wide pool (taking the stricter
  // window/status so a shared 5h exhaustion gates every model on that harness).
  // If a fresh concrete probe succeeded after an older shared auth-error, ignore
  // the superseded shared auth-error.
  const a = freshExact!;
  const b = freshShared!;
  if (b.status === 'auth-error' && a.source === 'probe' && a.status !== 'auth-error' && a.observedAt >= b.observedAt) {
    return { snapshot: a, stale: false };
  }
  const rankStatus = (s: QuotaPoolStatus): number =>
    s === 'auth-error' ? 4 : s === 'exhausted' ? 3 : s === 'warning' ? 2 : s === 'unavailable' ? 1 : 0;
  const aWinsStatus = rankStatus(a.status) >= rankStatus(b.status);
  const status = aWinsStatus ? a.status : b.status;
  const detail = aWinsStatus ? (a.detail ?? b.detail) : (b.detail ?? a.detail);
  const pickStricterWindow = (w1?: QuotaWindow, w2?: QuotaWindow): QuotaWindow | undefined => {
    const u1 = activeWindow(w1, now);
    const u2 = activeWindow(w2, now);
    if (u1 === undefined) return u2;
    if (u2 === undefined) return u1;
    return u1.remainingFraction <= u2.remainingFraction ? u1 : u2;
  };
  const aCd = a.cooldownUntil !== undefined && a.cooldownUntil > now ? a.cooldownUntil : undefined;
  const bCd = b.cooldownUntil !== undefined && b.cooldownUntil > now ? b.cooldownUntil : undefined;
  const cooldownUntil = aCd !== undefined && bCd !== undefined ? Math.max(aCd, bCd) : aCd ?? bCd;
  const shortWindow = pickStricterWindow(a.shortWindow, b.shortWindow);
  const longWindow = pickStricterWindow(a.longWindow, b.longWindow);
  return {
    stale: false,
    snapshot: {
      harness,
      pool,
      status,
      ...(shortWindow !== undefined ? { shortWindow } : {}),
      ...(longWindow !== undefined ? { longWindow } : {}),
      observedAt: Math.max(a.observedAt, b.observedAt),
      source: a.observedAt >= b.observedAt ? a.source : b.source,
      ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
      ...(detail !== undefined ? { detail } : {}),
    },
  };
}

function isInBurnDownWindow(
  win: QuotaWindow | undefined,
  burnDownMs: number,
  now: number,
): boolean {
  return (
    burnDownMs > 0 &&
    win?.resetsAt !== undefined &&
    win.resetsAt > now &&
    win.resetsAt - now <= burnDownMs
  );
}

function effectiveReserveFloor(
  configuredFloor: number,
  win: QuotaWindow | undefined,
  burnDownMs: number,
  now: number,
): number {
  return isInBurnDownWindow(win, burnDownMs, now) ? 0 : configuredFloor;
}

function gateForSnapshot(
  snap: QuotaPoolSnapshot,
  now: number,
  poolPolicy: ResolvedPoolQuotaPolicy,
): { reason: string; kind: 'soft' | 'hard' } | undefined {
  if (snap.status === 'auth-error') {
    return { reason: snap.detail ?? 'authentication failed', kind: 'hard' };
  }
  if (snap.cooldownUntil !== undefined && snap.cooldownUntil > now) {
    const mins = Math.max(1, Math.ceil((snap.cooldownUntil - now) / 60_000));
    return { reason: `in cooldown (${mins}m remaining)`, kind: 'hard' };
  }
  const shortWin = activeWindow(snap.shortWindow, now);
  const longWin = activeWindow(snap.longWindow, now);
  const hadExpiredReset =
    (snap.shortWindow?.resetsAt !== undefined && snap.shortWindow.resetsAt <= now) ||
    (snap.longWindow?.resetsAt !== undefined && snap.longWindow.resetsAt <= now);

  if (shortWin !== undefined && shortWin.remainingFraction <= 0) {
    return { reason: snap.detail ?? '5h remaining 0%', kind: 'hard' };
  }
  if (longWin !== undefined && longWin.remainingFraction <= 0) {
    return { reason: snap.detail ?? 'weekly remaining 0%', kind: 'hard' };
  }
  if (snap.status === 'exhausted') {
    // If all reported exhausted windows have already reset and no active cooldown
    // remains, treat the pool as recovered until the next observation.
    const hasNoWindows = snap.shortWindow === undefined && snap.longWindow === undefined;
    if (hasNoWindows || !hadExpiredReset) {
      return { reason: snap.detail ?? 'quota exhausted', kind: 'hard' };
    }
  }
  const effShortFloor = effectiveReserveFloor(poolPolicy.min5hRemaining, shortWin, poolPolicy.shortBurnDownMs, now);
  const effLongFloor = effectiveReserveFloor(poolPolicy.minWeeklyRemaining, longWin, poolPolicy.weeklyBurnDownMs, now);
  if (shortWin !== undefined && shortWin.remainingFraction < effShortFloor) {
    return {
      reason: `5h remaining ${Math.round(shortWin.remainingFraction * 100)}% < floor ${Math.round(effShortFloor * 100)}%`,
      kind: 'soft',
    };
  }
  if (longWin !== undefined && longWin.remainingFraction < effLongFloor) {
    return {
      reason: `weekly remaining ${Math.round(longWin.remainingFraction * 100)}% < floor ${Math.round(effLongFloor * 100)}%`,
      kind: 'soft',
    };
  }
  return undefined;
}

function spendableFraction(remaining: number, floor: number): number {
  const rem = clampFraction(remaining);
  const f = clampFraction(floor);
  if (f >= 1) return 0;
  return Math.max(0, (rem - f) / (1 - f));
}

/**
 * Compute a dynamic surplus / pace score for `quota-balanced` selection.
 *
 * Higher is better:
 * - **Weekly burn-rate / reset urgency:** normalizes weekly remaining capacity
 *   above the pool's reserve floor and divides by time remaining until reset
 *   (`pace`). A plan resetting soon with unused spendable quota gets a strong
 *   burn-down boost ("use-it-or-lose-it"), while a plan burning faster than
 *   its reset pace backs off.
 * - **Smooth 5-hour burst protection:** applies a continuous concave damper
 *   based on spendable 5-hour headroom above `min5hRemaining`, spreading burst
 *   load across plans well before any single plan exhausts its 5-hour window.
 * - **Per-pool weight & hysteresis:** scales by `poolPolicy.weight` (soft
 *   preference across differently sized plans) and adds a small roster-order
 *   `hysteresis` bonus so close scores stay stable without thrashing.
 */
export function computeBalancedScore(
  snap: QuotaPoolSnapshot | undefined,
  stale: boolean,
  index: number,
  total: number,
  now: number,
  config: ResolvedCandidateSelectionConfig,
  poolPolicy?: ResolvedPoolQuotaPolicy,
): number {
  const orderBonus = total > 1 ? config.hysteresis * (1 - index / (total - 1)) : config.hysteresis;
  const effectivePolicy =
    poolPolicy ??
    (snap !== undefined
      ? resolvePoolQuotaPolicy(config, snap.harness, snap.pool)
      : {
          min5hRemaining: config.min5hRemaining,
          minWeeklyRemaining: config.minWeeklyRemaining,
          weeklyBurnDownMs: config.weeklyBurnDownMs,
          shortBurnDownMs: config.shortBurnDownMs,
          weight: 1,
          hasOverride: false,
        });
  const weight = effectivePolicy.weight;

  if (snap === undefined) {
    // An unobserved pool with zero quota history scores conservatively so it
    // does not blindly outrank healthy probed pools while they still have
    // spendable headroom above their reserve floors.
    return 0.15 * weight + orderBonus;
  }
  if (stale) {
    return 0.5 * weight + orderBonus;
  }

  const shortWin = activeWindow(snap.shortWindow, now);
  const longWin = activeWindow(snap.longWindow, now);
  if (
    (shortWin !== undefined && shortWin.remainingFraction <= 0) ||
    (longWin !== undefined && longWin.remainingFraction <= 0)
  ) {
    return 0;
  }
  const effLongFloor = effectiveReserveFloor(
    effectivePolicy.minWeeklyRemaining,
    longWin,
    effectivePolicy.weeklyBurnDownMs,
    now,
  );
  const effShortFloor = effectiveReserveFloor(
    effectivePolicy.min5hRemaining,
    shortWin,
    effectivePolicy.shortBurnDownMs,
    now,
  );

  let longScore = 0.5;
  if (longWin !== undefined) {
    const rem = spendableFraction(longWin.remainingFraction, effLongFloor);
    const windowMs = longWin.windowMs ?? DEFAULT_LONG_WINDOW_MS;
    if (longWin.resetsAt !== undefined && longWin.resetsAt > now && windowMs > 0) {
      const timeRemainingFraction = clampFraction((longWin.resetsAt - now) / windowMs);
      // pace > 1 means we have more spendable weekly budget left than time left
      // before reset; floor the weekly time denominator at 0.002 (~20m of a 7d
      // week) so final-hours surplus keeps its urgency instead of flattening.
      const pace = rem / Math.max(timeRemainingFraction, 0.002);
      const inWeeklyBurnDown = isInBurnDownWindow(longWin, effectivePolicy.weeklyBurnDownMs, now);
      if (inWeeklyBurnDown && rem > 0 && pace > 1) {
        // Continuous at pace === 1 (both branches equal 0.45 * rem + 0.55 / 1.5),
        // with a steeper slope inside weeklyBurnDownMs so small expiring
        // fractions cleanly outrank healthy multi-day pools.
        longScore = 0.45 * rem + 0.55 / 1.5 + (Math.min(4.0, pace) - 1) / 1.5;
      } else {
        const urgency = Math.min(3.0, pace) / 1.5; // [0, 2.0]
        longScore = 0.45 * rem + 0.55 * urgency;
      }
    } else {
      longScore = rem;
    }
  } else if (shortWin !== undefined) {
    longScore = spendableFraction(shortWin.remainingFraction, effShortFloor);
  }

  // Smooth 5-hour burst protection that accounts for when the 5h window resets:
  // - If `resetsAt` is known, compare spendable 5h headroom against time left
  //   until the 5h reset (`shortPace`). A plan with 30% left resetting in 20m
  //   is safe to use (`shortPace >= 1`), whereas 30% left with 4h remaining
  //   backs off smoothly to avoid a multi-hour lockout.
  // - If `resetsAt` is absent (for example an untouched 100% bucket), damp
  //   smoothly by spendable 5h headroom directly.
  let shortDamper = 1.0;
  if (shortWin !== undefined) {
    const spendable5h = spendableFraction(shortWin.remainingFraction, effShortFloor);
    const shortWindowMs = shortWin.windowMs ?? DEFAULT_SHORT_WINDOW_MS;
    if (shortWin.resetsAt !== undefined && shortWin.resetsAt > now && shortWindowMs > 0) {
      const shortTimeRem = clampFraction((shortWin.resetsAt - now) / shortWindowMs);
      const shortPace = spendable5h / Math.max(shortTimeRem, 0.10);
      shortDamper = 0.25 + 0.75 * Math.pow(Math.min(1, shortPace), 0.7);
    } else {
      shortDamper = 0.25 + 0.75 * Math.pow(spendable5h, 0.65);
    }
  }

  return longScore * shortDamper * weight + orderBonus;
}

export interface QuotaSelectionOptions {
  candidates: readonly RosterCandidate[];
  stepHarness: string | undefined;
  isAvailable: (harnessId: string) => boolean;
  poolForCandidate?: (candidate: RosterCandidate) => string;
  cache?: QuotaCacheFile;
  config?: CandidateSelectionConfig;
  now?: number;
  /** Prior session harness on rejection rework; kept sticky when still eligible. */
  preferredHarness?: string;
  /** Optional prior session model for multi-pool harness stickiness. */
  preferredModel?: string;
}

/**
 * Select a candidate using the configured opt-in policy.
 *
 * When `policy === 'first-available'` (the default), delegates directly to
 * `selectCandidate` with zero quota influence.
 */
export function selectCandidateWithQuota(options: QuotaSelectionOptions): QuotaSelectionDecision {
  const cfg = resolveCandidateSelectionConfig(options.config);
  const now = options.now ?? Date.now();
  const cache = options.cache ?? emptyCache();

  if (cfg.policy === 'first-available') {
    const outcome = selectCandidate(options.candidates, options.stepHarness, options.isAvailable);
    const evaluations: CandidateEvaluation[] = options.candidates.map((candidate, index) => ({
      candidate,
      index,
      pool: options.poolForCandidate?.(candidate) ?? 'default',
      installed: options.isAvailable(candidate.harness),
      eligible: options.isAvailable(candidate.harness),
      stale: true,
      score: 0,
    }));
    const reason =
      outcome.kind === 'selected'
        ? `first-available: selected ${outcome.candidate.harness}/${outcome.candidate.model}`
        : outcome.kind === 'harness-policy'
          ? 'first-available: no candidate matches step harness policy'
          : 'first-available: no installed candidate harness';
    return { outcome, policy: cfg.policy, reason, allGated: false, evaluations };
  }

  const survivors =
    options.stepHarness !== undefined && options.stepHarness !== ''
      ? options.candidates.filter((c) => c.harness === options.stepHarness)
      : options.candidates;

  if (survivors.length === 0) {
    return {
      outcome: { kind: 'harness-policy', offered: options.candidates.map((c) => c.harness) },
      policy: cfg.policy,
      reason: `${cfg.policy}: no candidate matches step harness '${options.stepHarness}'`,
      allGated: false,
      evaluations: [],
    };
  }

  const evaluations: CandidateEvaluation[] = survivors.map((candidate, index) => {
    const installed = options.isAvailable(candidate.harness);
    const pool = options.poolForCandidate?.(candidate) ?? 'default';
    const poolPolicy = resolvePoolQuotaPolicy(cfg, candidate.harness, pool);
    if (!installed) {
      return {
        candidate,
        index,
        pool,
        installed: false,
        eligible: false,
        stale: true,
        score: -1,
        ...(poolPolicy.priority !== undefined ? { priority: poolPolicy.priority } : {}),
        gateKind: 'hard',
        gatedReason: 'harness not installed',
      };
    }
    const { snapshot, stale } = effectiveSnapshot(cache, candidate.harness, pool, now, cfg.staleAfterMs);
    const gate = snapshot !== undefined && !stale ? gateForSnapshot(snapshot, now, poolPolicy) : undefined;
    const eligible = gate === undefined;
    const score =
      cfg.policy === 'quota-balanced'
        ? computeBalancedScore(snapshot, stale, index, survivors.length, now, cfg, poolPolicy)
        : survivors.length - index;
    return {
      candidate,
      index,
      pool,
      installed: true,
      eligible,
      stale,
      score,
      ...(poolPolicy.priority !== undefined ? { priority: poolPolicy.priority } : {}),
      ...(gate !== undefined ? { gateKind: gate.kind, gatedReason: gate.reason } : {}),
      ...(snapshot !== undefined ? { snapshot } : {}),
    };
  });

  const installedEvals = evaluations.filter((e) => e.installed);
  if (installedEvals.length === 0) {
    return {
      outcome: { kind: 'none-available', offered: survivors.map((c) => c.harness) },
      policy: cfg.policy,
      reason: `${cfg.policy}: no installed candidate harness`,
      allGated: false,
      evaluations,
    };
  }

  const eligibleEvals = installedEvals.filter((e) => e.eligible);

  // Resume stickiness: if a rework attempt has a prior resumable session whose
  // harness (and model, for multi-pool harnesses) is still eligible, keep it to
  // preserve warm session continuity.
  if (options.preferredHarness !== undefined && options.preferredHarness !== '') {
    const stickyExact =
      options.preferredModel !== undefined && options.preferredModel !== ''
        ? eligibleEvals.find(
            (e) =>
              e.candidate.harness === options.preferredHarness &&
              e.candidate.model === options.preferredModel,
          )
        : undefined;
    const sticky =
      stickyExact ?? eligibleEvals.find((e) => e.candidate.harness === options.preferredHarness);
    if (sticky !== undefined) {
      return {
        outcome: { kind: 'selected', candidate: sticky.candidate },
        policy: cfg.policy,
        reason: `${cfg.policy}: kept prior session harness ${sticky.candidate.harness}/${sticky.candidate.model} (pool=${sticky.pool}, sticky resume)`,
        allGated: false,
        evaluations,
      };
    }
  }

  if (eligibleEvals.length > 0) {
    // Respect explicit per-pool priority tiers (lower runs first; unprioritized
    // pools share Infinity so ties preserve roster order or balanced scoring).
    const bestPriority = Math.min(...eligibleEvals.map((e) => e.priority ?? Number.POSITIVE_INFINITY));
    const tier = eligibleEvals.filter((e) => (e.priority ?? Number.POSITIVE_INFINITY) === bestPriority);
    let winner: CandidateEvaluation;
    if (cfg.policy === 'quota-fallback') {
      winner = tier[0]!;
    } else {
      winner = tier.reduce((best, current) =>
        current.score > best.score ? current : best,
      );
    }
    const skipped = installedEvals
      .filter((e) => !e.eligible)
      .map((e) => `${e.candidate.harness}/${e.pool} (${e.gatedReason})`)
      .join(', ');
    const snapDesc = formatSnapshotSummary(winner.snapshot, winner.stale);
    const prioDesc = winner.priority !== undefined ? `, priority=${winner.priority}` : '';
    const reason =
      `${cfg.policy}: selected ${winner.candidate.harness}/${winner.candidate.model} ` +
      `(pool=${winner.pool}${prioDesc}${snapDesc ? `, ${snapDesc}` : ''}` +
      `${cfg.policy === 'quota-balanced' ? `, score=${winner.score.toFixed(2)}` : ''}` +
      `${skipped ? `; skipped ${skipped}` : ''})`;
    return {
      outcome: { kind: 'selected', candidate: winner.candidate },
      policy: cfg.policy,
      reason,
      allGated: false,
      evaluations,
    };
  }

  // All installed candidates are gated.
  // 1) If any pool is only soft-gated (dipped below its configured reserve floor
  //    but still has remaining quota > 0 and no cooldown/auth-error), dip into
  //    the reserve with the most remaining headroom before touching an exhausted pool.
  const softGated = installedEvals.filter((e) => e.gateKind === 'soft');
  if (softGated.length > 0) {
    const minRemaining = (e: CandidateEvaluation): number => {
      const s = e.snapshot;
      if (s === undefined) return 0;
      const shortWin = activeWindow(s.shortWindow, now);
      const longWin = activeWindow(s.longWindow, now);
      return Math.min(shortWin?.remainingFraction ?? 1, longWin?.remainingFraction ?? 1);
    };
    const fallback = softGated.reduce((best, current) => {
      const curRem = minRemaining(current);
      const bestRem = minRemaining(best);
      if (curRem !== bestRem) return curRem > bestRem ? current : best;
      const curPrio = current.priority ?? Number.POSITIVE_INFINITY;
      const bestPrio = best.priority ?? Number.POSITIVE_INFINITY;
      if (curPrio !== bestPrio) return curPrio < bestPrio ? current : best;
      return current.index < best.index ? current : best;
    });
    return {
      outcome: { kind: 'selected', candidate: fallback.candidate },
      policy: cfg.policy,
      reason:
        `${cfg.policy}: all installed pools below reserve (${installedEvals.map((e) => `${e.candidate.harness}/${e.pool}: ${e.gatedReason}`).join('; ')}) ` +
        `— dipping into reserve on ${fallback.candidate.harness}/${fallback.candidate.model}`,
      allGated: true,
      evaluations,
    };
  }

  // 2) Every installed pool is hard-gated (exhausted, in cooldown, or auth-error):
  //    fail open by choosing the non-auth-error candidate with the soonest
  //    recovery/reset time across its actually-gated constraints.
  const nonAuthError = installedEvals.filter((e) => e.snapshot?.status !== 'auth-error');
  const poolToPickFrom = nonAuthError.length > 0 ? nonAuthError : installedEvals;
  const recoveryTime = (e: CandidateEvaluation): number => {
    const s = e.snapshot;
    if (s === undefined) return Number.POSITIVE_INFINITY;
    const poolPolicy = resolvePoolQuotaPolicy(cfg, e.candidate.harness, e.pool);
    const blockers: number[] = [];
    if (s.cooldownUntil !== undefined && s.cooldownUntil > now) blockers.push(s.cooldownUntil);
    const shortWin = activeWindow(s.shortWindow, now);
    const longWin = activeWindow(s.longWindow, now);
    const effShortFloor = effectiveReserveFloor(poolPolicy.min5hRemaining, shortWin, poolPolicy.shortBurnDownMs, now);
    const effLongFloor = effectiveReserveFloor(poolPolicy.minWeeklyRemaining, longWin, poolPolicy.weeklyBurnDownMs, now);
    if (
      shortWin !== undefined &&
      (shortWin.remainingFraction <= 0 || shortWin.remainingFraction < effShortFloor) &&
      shortWin.resetsAt !== undefined
    ) {
      blockers.push(shortWin.resetsAt);
    }
    if (
      longWin !== undefined &&
      (longWin.remainingFraction <= 0 || longWin.remainingFraction < effLongFloor) &&
      longWin.resetsAt !== undefined
    ) {
      blockers.push(longWin.resetsAt);
    }
    if (blockers.length > 0) return Math.max(...blockers);
    return shortWin?.resetsAt ?? longWin?.resetsAt ?? Number.POSITIVE_INFINITY;
  };
  const fallback = poolToPickFrom.reduce((best, current) =>
    recoveryTime(current) < recoveryTime(best) ? current : best,
  );
  return {
    outcome: { kind: 'selected', candidate: fallback.candidate },
    policy: cfg.policy,
    reason:
      `${cfg.policy}: all installed pools gated (${installedEvals.map((e) => `${e.candidate.harness}/${e.pool}: ${e.gatedReason}`).join('; ')}) ` +
      `— failing open to ${fallback.candidate.harness}/${fallback.candidate.model}`,
    allGated: true,
    evaluations,
  };
}

export function formatSnapshotSummary(snap: QuotaPoolSnapshot | undefined, stale: boolean): string {
  if (snap === undefined) return 'no quota data';
  const parts: string[] = [];
  if (snap.longWindow !== undefined) {
    parts.push(`weekly ${Math.round(snap.longWindow.remainingFraction * 100)}%`);
  }
  if (snap.shortWindow !== undefined) {
    parts.push(`5h ${Math.round(snap.shortWindow.remainingFraction * 100)}%`);
  }
  if (snap.status !== 'ok') parts.push(snap.status);
  if (stale) parts.push('stale');
  return parts.join(', ');
}

export interface QuotaProbeableAdapter {
  readonly id: string;
  installed?(env?: Record<string, string | undefined>): boolean;
  probeQuota?(
    signal?: AbortSignal,
    env?: Record<string, string | undefined>,
  ): Promise<readonly QuotaPoolSnapshot[]>;
}

/**
 * Probe all installed adapters that implement `probeQuota()` in parallel with a
 * bounded timeout, merging any returned snapshots into `cachePath`. Never throws
 * on individual probe failures so callers stay fail-open.
 */
export async function probeInstalledQuotas(
  adapters: readonly QuotaProbeableAdapter[],
  options: {
    env?: Record<string, string | undefined>;
    cachePath?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    now?: () => number;
    onError?: (harnessId: string, error: unknown) => void;
  } = {},
): Promise<{ snapshots: QuotaPoolSnapshot[]; cache: QuotaCacheFile }> {
  const env = options.env ?? process.env;
  const path = options.cachePath ?? quotaCachePath(env);
  if (options.signal?.aborted) {
    return { snapshots: [], cache: readQuotaCache(path) };
  }
  const timeoutMs = options.timeoutMs ?? 10_000;
  const now = options.now ?? (() => Date.now());
  const snapshots: QuotaPoolSnapshot[] = [];

  const eligible = adapters.filter(
    (adapter) =>
      typeof adapter.probeQuota === 'function' &&
      (adapter.installed === undefined || adapter.installed(env)),
  );

  await Promise.all(
    eligible.map(async (adapter) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const onParentAbort = () => controller.abort();
      options.signal?.addEventListener('abort', onParentAbort, { once: true });
      try {
        const res = await adapter.probeQuota!(controller.signal, env);
        for (const snap of res) snapshots.push(snap);
      } catch (err) {
        options.onError?.(adapter.id, err);
      } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onParentAbort);
      }
    }),
  );

  const cache = snapshots.length > 0 ? mergeQuotaSnapshots(path, snapshots, now()) : readQuotaCache(path);
  return { snapshots, cache };
}
