import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  computeBalancedScore,
  isAuthError,
  mergeQuotaSnapshots,
  probeInstalledQuotas,
  quotaPoolKey,
  readQuotaCache,
  recordPoolAuthError,
  recordPoolCooldown,
  resolveCandidateSelectionConfig,
  selectCandidateWithQuota,
  type QuotaPoolSnapshot,
} from '../src/harness/quota.ts';
import {
  antigravityQuotaPoolForModel,
  parseAntigravityUsageJson,
  probeAntigravityQuota,
} from '../src/harness/antigravity.ts';
import {
  codexQuotaPoolForModel,
  mapNotification,
  parseCodexRateLimits,
} from '../src/harness/codex.ts';
import {
  claudeQuotaPoolForModel,
  mapClaudeRateLimitEvent,
} from '../src/harness/claude.ts';
import { validateSettings } from '../src/settings/settings.ts';
import { createAgentRunLoop } from '../src/agent/loop.ts';
import { createFakeAdapter } from '../src/harness/fake.ts';
import { createShiftLoop } from '../src/shift/loop.ts';
import type { HubClient } from '../src/hub/client.ts';
import type { OrderPacket } from '../src/hub/types.ts';

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('antigravity parses agy usage --json into separate gemini and 3p pools', () => {
  const raw = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.34, reset_time: '2026-12-17T17:32:27Z' },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.99, reset_time: '2026-12-15T07:06:04Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.72, reset_time: '2026-12-20T00:28:00Z' },
              { id: '3p-5h', window: '5h', remaining_fraction: 1 },
            ],
          },
        ],
      },
    },
  });
  const now = Date.parse('2026-12-15T02:00:00Z');
  const snaps = parseAntigravityUsageJson(raw, now);
  assert.equal(snaps.length, 2);
  const gemini = snaps.find((s) => s.pool === 'gemini');
  const thirdParty = snaps.find((s) => s.pool === '3p');
  assert.ok(gemini !== undefined && thirdParty !== undefined);
  assert.equal(gemini.harness, 'antigravity');
  assert.equal(gemini.longWindow?.remainingFraction, 0.34);
  assert.equal(gemini.shortWindow?.remainingFraction, 0.99);
  assert.equal(thirdParty.longWindow?.remainingFraction, 0.72);
  assert.equal(thirdParty.shortWindow?.remainingFraction, 1);
  assert.equal(antigravityQuotaPoolForModel('gemini-4-neon'), 'gemini');
  assert.equal(antigravityQuotaPoolForModel('claude-opus-5-5'), '3p');
  assert.equal(antigravityQuotaPoolForModel('gpt-5.6'), '3p');
});

test('codex parses rateLimitsByLimitId and live account/rateLimits/updated notifications', () => {
  const now = Date.parse('2026-12-15T02:00:00Z');
  const payload = {
    ordinaryUsageAllowed: true,
    rateLimits: {
      limitId: 'codex',
      primary: { usedPercent: 20, resetsAt: 1797310000, windowDurationMins: 300 },
      secondary: { usedPercent: 10, resetsAt: 1797700000, windowDurationMins: 10080 },
    },
    rateLimitsByLimitId: {
      codex: {
        limitId: 'codex',
        primary: { usedPercent: 20, resetsAt: 1797310000, windowDurationMins: 300 },
        secondary: { usedPercent: 10, resetsAt: 1797700000, windowDurationMins: 10080 },
      },
    },
  };
  const snaps = parseCodexRateLimits(payload, 'probe', now);
  assert.equal(snaps.length, 1);
  assert.equal(snaps[0]!.harness, 'codex');
  assert.equal(snaps[0]!.pool, 'codex');
  assert.equal(snaps[0]!.status, 'ok');
  assert.ok(Math.abs((snaps[0]!.shortWindow?.remainingFraction ?? 0) - 0.8) < 1e-6);
  assert.ok(Math.abs((snaps[0]!.longWindow?.remainingFraction ?? 0) - 0.9) < 1e-6);
  assert.equal(codexQuotaPoolForModel('gpt-5.6-sol'), 'codex');

  const notif = mapNotification('account/rateLimits/updated', {
    rateLimits: {
      limitId: 'codex',
      rateLimitReachedType: 'rate_limit_reached',
      primary: { usedPercent: 100, resetsAt: 1797310000, windowDurationMins: 300 },
    },
  });
  assert.ok(notif !== undefined && notif.kind === 'rate_limit');
  assert.equal(notif.status, 'exhausted');
  assert.equal(notif.cooldownUntil, 1797310000 * 1_000);
});

test('claude maps SDKRateLimitInfo across five_hour and model-scoped seven_day windows', () => {
  const fiveHour = mapClaudeRateLimitEvent({
    status: 'allowed_warning',
    rateLimitType: 'five_hour',
    utilization: 0.88,
    resetsAt: 1797310000,
  });
  assert.ok(fiveHour !== undefined && fiveHour.kind === 'rate_limit');
  assert.equal(fiveHour.pool, 'default');
  assert.equal(fiveHour.status, 'warning');
  assert.ok(Math.abs((fiveHour.shortWindow?.remainingFraction ?? 0) - 0.12) < 1e-6);

  const opusRejected = mapClaudeRateLimitEvent({
    status: 'rejected',
    rateLimitType: 'seven_day_opus',
    utilization: 100,
    resetsAt: 1797700000,
  });
  assert.ok(opusRejected !== undefined && opusRejected.kind === 'rate_limit');
  assert.equal(opusRejected.pool, 'seven_day_opus');
  assert.equal(opusRejected.status, 'exhausted');
  assert.equal(opusRejected.cooldownUntil, 1797700000 * 1_000);
  assert.equal(claudeQuotaPoolForModel('claude-opus-5'), 'seven_day_opus');
  assert.equal(claudeQuotaPoolForModel('claude-sonnet-5'), 'seven_day_sonnet');
});

test('quota cache merges partial updates atomically and fails open on corrupt JSON', () => {
  const dir = tempDir('owenloop-quota-cache-');
  try {
    const path = join(dir, 'quota-cache.json');
    writeFileSync(path, '{not valid json', 'utf8');
    assert.deepEqual(Object.keys(readQuotaCache(path).pools), []);

    const t1 = 1_000_000;
    mergeQuotaSnapshots(
      path,
      [
        {
          harness: 'claude-code',
          pool: 'default',
          status: 'ok',
          longWindow: { remainingFraction: 0.75 },
          observedAt: t1,
          source: 'live-event',
        },
      ],
      t1,
    );
    mergeQuotaSnapshots(
      path,
      [
        {
          harness: 'claude-code',
          pool: 'default',
          status: 'warning',
          shortWindow: { remainingFraction: 0.12 },
          observedAt: t1 + 5_000,
          source: 'live-event',
        },
      ],
      t1 + 5_000,
    );
    const cache = readQuotaCache(path);
    const snap = cache.pools[quotaPoolKey('claude-code', 'default')];
    assert.ok(snap !== undefined);
    assert.equal(snap.longWindow?.remainingFraction, 0.75, 'preserved existing weekly window');
    assert.equal(snap.shortWindow?.remainingFraction, 0.12, 'merged new 5h window');

    recordPoolCooldown(path, 'claude-code', 'default', t1 + 60_000, 'HTTP 429', t1 + 10_000);
    const afterCooldown = readQuotaCache(path).pools[quotaPoolKey('claude-code', 'default')];
    assert.equal(afterCooldown?.status, 'exhausted');
    assert.equal(afterCooldown?.cooldownUntil, t1 + 60_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('quota-fallback skips exhausted, auth-error, and below-floor pools while failing open when stale', () => {
  const now = Date.parse('2026-12-15T02:00:00Z');
  const candidates = [
    { harness: 'antigravity', model: 'gemini-4-neon', effort: 'high' },
    { harness: 'antigravity', model: 'claude-opus-5-5', effort: 'high' },
    { harness: 'codex', model: 'gpt-5.6-sol', effort: 'xhigh' },
  ] as const;
  const poolForCandidate = (c: { harness: string; model: string }) =>
    c.harness === 'antigravity' ? antigravityQuotaPoolForModel(c.model) : 'codex';

  const cache = {
    version: 1 as const,
    pools: {
      [quotaPoolKey('antigravity', 'gemini')]: {
        harness: 'antigravity',
        pool: 'gemini',
        status: 'warning' as const,
        shortWindow: { remainingFraction: 0.04 },
        longWindow: { remainingFraction: 0.34 },
        observedAt: now - 10_000,
        source: 'probe' as const,
      },
      [quotaPoolKey('antigravity', '3p')]: {
        harness: 'antigravity',
        pool: '3p',
        status: 'ok' as const,
        shortWindow: { remainingFraction: 1.0 },
        longWindow: { remainingFraction: 0.72 },
        observedAt: now - 10_000,
        source: 'probe' as const,
      },
      [quotaPoolKey('codex', 'codex')]: {
        harness: 'codex',
        pool: 'codex',
        status: 'auth-error' as const,
        observedAt: now - 10_000,
        source: 'probe' as const,
        detail: 'token expired',
      },
    },
  };

  // Default policy keeps static order.
  const defaultRes = selectCandidateWithQuota({
    candidates,
    stepHarness: undefined,
    isAvailable: () => true,
    poolForCandidate,
    cache,
    config: { policy: 'first-available' },
    now,
  });
  assert.equal(defaultRes.outcome.kind, 'selected');
  assert.equal(defaultRes.outcome.candidate.model, 'gemini-4-neon');

  // quota-fallback skips gemini (5h 4% < 10%) and selects antigravity 3p pool.
  const fbRes = selectCandidateWithQuota({
    candidates,
    stepHarness: undefined,
    isAvailable: () => true,
    poolForCandidate,
    cache,
    config: { policy: 'quota-fallback', min5hRemaining: 0.10 },
    now,
  });
  assert.equal(fbRes.outcome.kind, 'selected');
  assert.equal(fbRes.outcome.candidate.model, 'claude-opus-5-5');
  assert.match(fbRes.reason, /skipped antigravity\/gemini/);

  // Stale cache fails open to static roster order.
  const staleRes = selectCandidateWithQuota({
    candidates,
    stepHarness: undefined,
    isAvailable: () => true,
    poolForCandidate,
    cache,
    config: { policy: 'quota-fallback', staleAfterMs: 1_000 },
    now,
  });
  assert.equal(staleRes.outcome.kind, 'selected');
  assert.equal(staleRes.outcome.candidate.model, 'gemini-4-neon');

  // step.x.harness.id hard constraint is respected before quota selection.
  const pinnedRes = selectCandidateWithQuota({
    candidates,
    stepHarness: 'codex',
    isAvailable: () => true,
    poolForCandidate,
    cache,
    config: { policy: 'quota-fallback' },
    now,
  });
  assert.equal(pinnedRes.outcome.kind, 'selected');
  assert.equal(pinnedRes.outcome.candidate.harness, 'codex');
  assert.equal(pinnedRes.allGated, true);
});

test('quota-balanced favors higher surplus/expiring weekly budget and preserves sticky rework harness', () => {
  const now = Date.parse('2026-12-15T02:00:00Z');
  const candidates = [
    { harness: 'antigravity', model: 'gemini-4-neon', effort: 'high' },
    { harness: 'antigravity', model: 'claude-opus-5-5', effort: 'high' },
    { harness: 'codex', model: 'gpt-5.6-sol', effort: 'xhigh' },
  ] as const;
  const poolForCandidate = (c: { harness: string; model: string }) =>
    c.harness === 'antigravity' ? antigravityQuotaPoolForModel(c.model) : 'codex';

  const cache = {
    version: 1 as const,
    pools: {
      [quotaPoolKey('antigravity', 'gemini')]: {
        harness: 'antigravity',
        pool: 'gemini',
        status: 'ok' as const,
        shortWindow: { remainingFraction: 0.99 },
        longWindow: { remainingFraction: 0.34, resetsAt: Date.parse('2026-12-17T17:32:27Z') },
        observedAt: now - 5_000,
        source: 'probe' as const,
      },
      [quotaPoolKey('antigravity', '3p')]: {
        harness: 'antigravity',
        pool: '3p',
        status: 'ok' as const,
        shortWindow: { remainingFraction: 1.0 },
        longWindow: { remainingFraction: 0.72, resetsAt: Date.parse('2026-12-20T00:28:00Z') },
        observedAt: now - 5_000,
        source: 'probe' as const,
      },
      [quotaPoolKey('codex', 'codex')]: {
        harness: 'codex',
        pool: 'codex',
        status: 'ok' as const,
        shortWindow: { remainingFraction: 1.0 },
        longWindow: { remainingFraction: 0.60, resetsAt: now + 12 * 3_600_000 }, // 60% left with 12h until reset!
        observedAt: now - 5_000,
        source: 'probe' as const,
      },
    },
  };

  // Between gemini (34%) and 3p (72%) alone, 3p wins; with codex expiring in 12h with 60% left, codex wins!
  const balancedAll = selectCandidateWithQuota({
    candidates,
    stepHarness: undefined,
    isAvailable: () => true,
    poolForCandidate,
    cache,
    config: { policy: 'quota-balanced', hysteresis: 0.10 },
    now,
  });
  assert.equal(balancedAll.outcome.kind, 'selected');
  assert.equal(balancedAll.outcome.candidate.harness, 'codex');

  // Without codex installed, antigravity 3p (72%) beats gemini (34%).
  const balancedAgy = selectCandidateWithQuota({
    candidates,
    stepHarness: undefined,
    isAvailable: (h) => h === 'antigravity',
    poolForCandidate,
    cache,
    config: { policy: 'quota-balanced', hysteresis: 0.10 },
    now,
  });
  assert.equal(balancedAgy.outcome.kind, 'selected');
  assert.equal(balancedAgy.outcome.candidate.model, 'claude-opus-5-5');

  // Sticky rework keeps prior harness when still eligible.
  const sticky = selectCandidateWithQuota({
    candidates,
    stepHarness: undefined,
    isAvailable: () => true,
    poolForCandidate,
    cache,
    config: { policy: 'quota-balanced', hysteresis: 0.10 },
    now,
    preferredHarness: 'antigravity',
  });
  assert.equal(sticky.outcome.kind, 'selected');
  assert.equal(sticky.outcome.candidate.harness, 'antigravity');
  assert.match(sticky.reason, /sticky resume/);

  // 5h burst damper penalizes a pool whose 5h window dropped below 25%.
  const scoreCfg = resolveCandidateSelectionConfig({ policy: 'quota-balanced', hysteresis: 0.1 });
  const full5h = computeBalancedScore(
    { harness: 'a', pool: 'p', status: 'ok', shortWindow: { remainingFraction: 1 }, longWindow: { remainingFraction: 0.8 }, observedAt: now, source: 'probe' },
    false,
    0,
    2,
    now,
    scoreCfg,
  );
  const low5h = computeBalancedScore(
    { harness: 'a', pool: 'p', status: 'ok', shortWindow: { remainingFraction: 0.12 }, longWindow: { remainingFraction: 0.8 }, observedAt: now, source: 'probe' },
    false,
    0,
    2,
    now,
    scoreCfg,
  );
  assert.ok(full5h > low5h);
});

test('per-pool reserves, priority tiers, weights, and soft-vs-hard reserve fallback work end to end', () => {
  const now = Date.parse('2026-12-15T10:00:00Z');
  // Intentionally list candidates in reverse priority order to prove `priority` overrides roster order.
  const candidates = [
    { harness: 'codex', model: 'gpt-5.4', effort: 'high' },
    { harness: 'antigravity', model: 'claude-opus-4-6', effort: 'high' },
    { harness: 'antigravity', model: 'gemini-3-pro', effort: 'high' },
  ];
  const poolForCandidate = (c: { harness: string; model: string }) =>
    c.harness === 'antigravity' ? antigravityQuotaPoolForModel(c.model) : codexQuotaPoolForModel(c.model);

  const waterfallConfig = {
    policy: 'quota-fallback' as const,
    min5hRemaining: 0.1,
    minWeeklyRemaining: 0.05,
    pools: {
      'antigravity/gemini': { priority: 1, minWeeklyRemaining: 0.30, min5hRemaining: 0.15 },
      'antigravity/3p': { priority: 2, minWeeklyRemaining: 0.20 },
      'codex/codex': { priority: 3, minWeeklyRemaining: 0.05 },
    },
  };

  const makeCache = (geminiW: number, p3W: number, codexW: number, codexStatus: 'ok' | 'exhausted' = 'ok') => ({
    version: 1 as const,
    pools: {
      'antigravity::gemini': {
        harness: 'antigravity',
        pool: 'gemini',
        status: 'ok' as const,
        shortWindow: { remainingFraction: 0.9, resetsAt: now + 3_600_000 },
        longWindow: { remainingFraction: geminiW, resetsAt: now + 2 * 86_400_000 },
        observedAt: now,
        source: 'probe' as const,
      },
      'antigravity::3p': {
        harness: 'antigravity',
        pool: '3p',
        status: 'ok' as const,
        shortWindow: { remainingFraction: 0.9, resetsAt: now + 3_600_000 },
        longWindow: { remainingFraction: p3W, resetsAt: now + 4 * 86_400_000 },
        observedAt: now,
        source: 'probe' as const,
      },
      'codex::codex': {
        harness: 'codex',
        pool: 'codex',
        status: codexStatus,
        shortWindow: { remainingFraction: codexStatus === 'exhausted' ? 0 : 0.9, resetsAt: now + 1_800_000 },
        longWindow: { remainingFraction: codexW, resetsAt: now + 4 * 86_400_000 },
        observedAt: now,
        source: 'probe' as const,
      },
    },
  });

  // 1) Gemini at 35% (>= 30% reserve) -> priority 1 wins.
  const step1 = selectCandidateWithQuota({
    candidates,
    stepHarness: undefined,
    isAvailable: () => true,
    poolForCandidate,
    cache: makeCache(0.35, 0.72, 0.89),
    config: waterfallConfig,
    now,
  });
  assert.equal(step1.outcome.kind, 'selected');
  assert.equal(step1.outcome.candidate.model, 'gemini-3-pro');

  // 2) Gemini drops to 26% (< 30% reserve) -> spills to priority 2 (3p at 65% >= 20%).
  const step2 = selectCandidateWithQuota({
    candidates,
    stepHarness: undefined,
    isAvailable: () => true,
    poolForCandidate,
    cache: makeCache(0.26, 0.65, 0.89),
    config: waterfallConfig,
    now,
  });
  assert.equal(step2.outcome.kind, 'selected');
  assert.equal(step2.outcome.candidate.model, 'claude-opus-4-6');
  assert.match(step2.reason, /floor 30%/);

  // 3) 3p drops to 18% (< 20% reserve) -> spills to priority 3 (codex at 89% >= 5%).
  const step3 = selectCandidateWithQuota({
    candidates,
    stepHarness: undefined,
    isAvailable: () => true,
    poolForCandidate,
    cache: makeCache(0.26, 0.18, 0.89),
    config: waterfallConfig,
    now,
  });
  assert.equal(step3.outcome.kind, 'selected');
  assert.equal(step3.outcome.candidate.harness, 'codex');

  // 4) Codex hits 0% (hard-exhausted) while Gemini=26% and 3p=18% are only soft-reserved:
  //    dips into Gemini's soft reserve (26% > 18%) and NEVER picks hard-exhausted Codex even though Codex resets sooner.
  const step4 = selectCandidateWithQuota({
    candidates,
    stepHarness: undefined,
    isAvailable: () => true,
    poolForCandidate,
    cache: makeCache(0.26, 0.18, 0, 'exhausted'),
    config: waterfallConfig,
    now,
  });
  assert.equal(step4.outcome.kind, 'selected');
  assert.equal(step4.outcome.candidate.model, 'gemini-3-pro');
  assert.equal(step4.allGated, true);
  assert.match(step4.reason, /dipping into reserve/);

  // 5) Tiered quota-balanced + weight: both Gemini and 3p in priority 1, Codex in priority 2.
  //    With equal remaining (50%) and higher weight on 3p, 3p wins inside tier 1; Codex waits until both hit reserves.
  const tieredBalanced = {
    policy: 'quota-balanced' as const,
    hysteresis: 0.05,
    pools: {
      'antigravity/gemini': { priority: 1, minWeeklyRemaining: 0.30, weight: 1.0 },
      'antigravity/3p': { priority: 1, minWeeklyRemaining: 0.20, weight: 1.8 },
      'codex/codex': { priority: 2, minWeeklyRemaining: 0.05 },
    },
  };
  const balancedTier1 = selectCandidateWithQuota({
    candidates,
    stepHarness: undefined,
    isAvailable: () => true,
    poolForCandidate,
    cache: makeCache(0.50, 0.50, 0.99),
    config: tieredBalanced,
    now,
  });
  assert.equal(balancedTier1.outcome.kind, 'selected');
  assert.equal(balancedTier1.outcome.candidate.model, 'claude-opus-4-6');

  const balancedTier2 = selectCandidateWithQuota({
    candidates,
    stepHarness: undefined,
    isAvailable: () => true,
    poolForCandidate,
    cache: makeCache(0.25, 0.15, 0.99),
    config: tieredBalanced,
    now,
  });
  assert.equal(balancedTier2.outcome.kind, 'selected');
  assert.equal(balancedTier2.outcome.candidate.harness, 'codex');

  // 6) Expiring-today weekly burn-down: a pool resetting in 12h with 40% weekly
  //    left beats a fresh 90% pool resetting in 6 days even when the fresh pool
  //    sits at roster slot [0] with hysteresis.
  const expiringCache = {
    version: 1 as const,
    pools: {
      'codex::codex': {
        harness: 'codex',
        pool: 'codex',
        status: 'ok' as const,
        shortWindow: { remainingFraction: 0.9, resetsAt: now + 3_600_000 },
        longWindow: { remainingFraction: 0.90, resetsAt: now + 6 * 86_400_000 },
        observedAt: now,
        source: 'probe' as const,
      },
      'antigravity::3p': {
        harness: 'antigravity',
        pool: '3p',
        status: 'ok' as const,
        shortWindow: { remainingFraction: 0.9, resetsAt: now + 3_600_000 },
        longWindow: { remainingFraction: 0.40, resetsAt: now + 12 * 3_600_000 },
        observedAt: now,
        source: 'probe' as const,
      },
      'antigravity::gemini': {
        harness: 'antigravity',
        pool: 'gemini',
        status: 'ok' as const,
        shortWindow: { remainingFraction: 0.9, resetsAt: now + 3_600_000 },
        longWindow: { remainingFraction: 0.20, resetsAt: now + 5 * 86_400_000 },
        observedAt: now,
        source: 'probe' as const,
      },
    },
  };
  const expiringPick = selectCandidateWithQuota({
    candidates,
    stepHarness: undefined,
    isAvailable: () => true,
    poolForCandidate,
    cache: expiringCache,
    config: { policy: 'quota-balanced', hysteresis: 0.1 },
    now,
  });
  assert.equal(expiringPick.outcome.kind, 'selected');
  assert.equal(expiringPick.outcome.candidate.model, 'claude-opus-4-6');

  // 7) Smooth 5h protection aware of 5h resetsAt:
  //    a) Two pools with identical weekly surplus and 4h left in their 5h window:
  //       the pool down to 45% yields to the fresh 95% 5h pool well before 25%.
  const burstSpreadCache = {
    version: 1 as const,
    pools: {
      'codex::codex': {
        harness: 'codex',
        pool: 'codex',
        status: 'ok' as const,
        shortWindow: { remainingFraction: 0.45, resetsAt: now + 4 * 3_600_000 },
        longWindow: { remainingFraction: 0.80, resetsAt: now + 5 * 86_400_000 },
        observedAt: now,
        source: 'probe' as const,
      },
      'antigravity::3p': {
        harness: 'antigravity',
        pool: '3p',
        status: 'ok' as const,
        shortWindow: { remainingFraction: 0.95, resetsAt: now + 4 * 3_600_000 },
        longWindow: { remainingFraction: 0.80, resetsAt: now + 5 * 86_400_000 },
        observedAt: now,
        source: 'probe' as const,
      },
      'antigravity::gemini': {
        harness: 'antigravity',
        pool: 'gemini',
        status: 'ok' as const,
        shortWindow: { remainingFraction: 0.50, resetsAt: now + 4 * 3_600_000 },
        longWindow: { remainingFraction: 0.30, resetsAt: now + 5 * 86_400_000 },
        observedAt: now,
        source: 'probe' as const,
      },
    },
  };
  const burstPick = selectCandidateWithQuota({
    candidates,
    stepHarness: undefined,
    isAvailable: () => true,
    poolForCandidate,
    cache: burstSpreadCache,
    config: { policy: 'quota-balanced', hysteresis: 0.08 },
    now,
  });
  assert.equal(burstPick.outcome.kind, 'selected');
  assert.equal(burstPick.outcome.candidate.model, 'claude-opus-4-6');

  //    b) Two pools both at 35% 5h remaining: the one resetting in 20 minutes
  //       is safe to use over the one that won't reset for 4.5 hours.
  const fiveHourResetCache = {
    version: 1 as const,
    pools: {
      'codex::codex': {
        harness: 'codex',
        pool: 'codex',
        status: 'ok' as const,
        shortWindow: { remainingFraction: 0.35, resetsAt: now + 4.5 * 3_600_000 },
        longWindow: { remainingFraction: 0.70, resetsAt: now + 5 * 86_400_000 },
        observedAt: now,
        source: 'probe' as const,
      },
      'antigravity::3p': {
        harness: 'antigravity',
        pool: '3p',
        status: 'ok' as const,
        shortWindow: { remainingFraction: 0.35, resetsAt: now + 20 * 60_000 },
        longWindow: { remainingFraction: 0.70, resetsAt: now + 5 * 86_400_000 },
        observedAt: now,
        source: 'probe' as const,
      },
      'antigravity::gemini': {
        harness: 'antigravity',
        pool: 'gemini',
        status: 'ok' as const,
        shortWindow: { remainingFraction: 0.20, resetsAt: now + 4.5 * 3_600_000 },
        longWindow: { remainingFraction: 0.30, resetsAt: now + 5 * 86_400_000 },
        observedAt: now,
        source: 'probe' as const,
      },
    },
  };
  const fiveHourResetPick = selectCandidateWithQuota({
    candidates,
    stepHarness: undefined,
    isAvailable: () => true,
    poolForCandidate,
    cache: fiveHourResetCache,
    config: { policy: 'quota-balanced', hysteresis: 0.08 },
    now,
  });
  assert.equal(fiveHourResetPick.outcome.kind, 'selected');
  assert.equal(fiveHourResetPick.outcome.candidate.model, 'claude-opus-4-6');

  // 8) Burn-down before reset: a pool with a 30% weekly reserve sitting at 22%
  //    is normally gated out, but once within `weeklyBurnDownMs` (default 12h)
  //    of reset, its reserve floor relaxes to 0 and quota-balanced burns it down.
  const burnDownPoolConfig = {
    policy: 'quota-balanced' as const,
    weeklyBurnDownMs: 12 * 3_600_000,
    shortBurnDownMs: 30 * 60_000,
    pools: {
      'antigravity/gemini': { minWeeklyRemaining: 0.30, min5hRemaining: 0.15 },
      'antigravity/3p': { minWeeklyRemaining: 0.20 },
      'codex/codex': { minWeeklyRemaining: 0.05 },
    },
  };
  const burnDownCache = {
    version: 1 as const,
    pools: {
      'antigravity::gemini': {
        harness: 'antigravity',
        pool: 'gemini',
        status: 'ok' as const,
        shortWindow: { remainingFraction: 0.90, resetsAt: now + 4 * 3_600_000 },
        longWindow: { remainingFraction: 0.22, resetsAt: now + 6 * 3_600_000 }, // 6h before reset (< 12h)!
        observedAt: now,
        source: 'probe' as const,
      },
      'antigravity::3p': {
        harness: 'antigravity',
        pool: '3p',
        status: 'ok' as const,
        shortWindow: { remainingFraction: 0.90, resetsAt: now + 4 * 3_600_000 },
        longWindow: { remainingFraction: 0.70, resetsAt: now + 5 * 86_400_000 },
        observedAt: now,
        source: 'probe' as const,
      },
      'codex::codex': {
        harness: 'codex',
        pool: 'codex',
        status: 'ok' as const,
        shortWindow: { remainingFraction: 0.90, resetsAt: now + 4 * 3_600_000 },
        longWindow: { remainingFraction: 0.85, resetsAt: now + 5 * 86_400_000 },
        observedAt: now,
        source: 'probe' as const,
      },
    },
  };
  const burnDownPick = selectCandidateWithQuota({
    candidates,
    stepHarness: undefined,
    isAvailable: () => true,
    poolForCandidate,
    cache: burnDownCache,
    config: burnDownPoolConfig,
    now,
  });
  assert.equal(burnDownPick.outcome.kind, 'selected');
  assert.equal(burnDownPick.outcome.candidate.model, 'gemini-3-pro', 'expiring reserve inside weeklyBurnDownMs is un-gated and burned down');

  // With weeklyBurnDownMs: 0, the 30% reserve stays strictly enforced even 6h before reset.
  const strictReservePick = selectCandidateWithQuota({
    candidates,
    stepHarness: undefined,
    isAvailable: () => true,
    poolForCandidate,
    cache: burnDownCache,
    config: { ...burnDownPoolConfig, weeklyBurnDownMs: 0 },
    now,
  });
  assert.equal(strictReservePick.outcome.kind, 'selected');
  assert.notEqual(strictReservePick.outcome.candidate.model, 'gemini-3-pro');

  // Same for shortBurnDownMs: 8% 5h (< 15% floor) is un-gated when 15m from 5h reset.
  const shortBurnDownCache = structuredClone(burnDownCache);
  shortBurnDownCache.pools['antigravity::gemini']!.shortWindow = {
    remainingFraction: 0.08,
    resetsAt: now + 15 * 60_000,
  };
  const shortBurnPick = selectCandidateWithQuota({
    candidates,
    stepHarness: undefined,
    isAvailable: () => true,
    poolForCandidate,
    cache: shortBurnDownCache,
    config: burnDownPoolConfig,
    now,
  });
  assert.equal(shortBurnPick.outcome.kind, 'selected');
  assert.equal(shortBurnPick.outcome.candidate.model, 'gemini-3-pro');
});

test('validateSettings accepts valid candidateSelection and noSubmitNudges and rejects invalid values', () => {
  const valid = validateSettings(
    {
      noSubmitNudges: 1,
      candidateSelection: {
        policy: 'quota-balanced',
        min5hRemaining: 0.15,
        minWeeklyRemaining: 0.05,
        hysteresis: 0.1,
        staleAfterMs: 600_000,
        probeIntervalMs: 300_000,
        cooldownMs: 120_000,
        weeklyBurnDownMs: 43_200_000,
        shortBurnDownMs: 1_800_000,
        pools: {
          'antigravity/gemini': { priority: 1, minWeeklyRemaining: 0.30, min5hRemaining: 0.15, weeklyBurnDownMs: 21_600_000, weight: 1.0 },
          'antigravity/3p': { priority: 2, minWeeklyRemaining: 0.20, weight: 1.5 },
          codex: { priority: 3, minWeeklyRemaining: 0.05 },
        },
      },
    },
    '/tmp/settings.json',
  );
  assert.deepEqual(valid.unrecognized, []);
  assert.equal(valid.settings.candidateSelection?.policy, 'quota-balanced');
  assert.equal(valid.settings.candidateSelection?.pools?.['antigravity/gemini']?.minWeeklyRemaining, 0.30);
  assert.equal(valid.settings.noSubmitNudges, 1);

  assert.throws(
    () => validateSettings({ candidateSelection: { policy: 'bogus' } }, '/tmp/settings.json'),
    /candidateSelection\.policy/,
  );
  assert.throws(
    () => validateSettings({ candidateSelection: { min5hRemaining: 1.5 } }, '/tmp/settings.json'),
    /min5hRemaining/,
  );
  assert.throws(
    () => validateSettings({ candidateSelection: { pools: { 'antigravity/gemini': { weight: 0 } } } }, '/tmp/settings.json'),
    /weight/,
  );
  assert.throws(
    () => validateSettings({ candidateSelection: { pools: { 'antigravity/gemini': { bogus: 1 } } } }, '/tmp/settings.json'),
    /bogus/,
  );
  assert.throws(
    () => validateSettings({ noSubmitNudges: -1 }, '/tmp/settings.json'),
    /noSubmitNudges/,
  );
});

test('agent loop sends one bounded same-session submit nudge and records live rate_limit events', async () => {
  const recordedEvents: QuotaPoolSnapshot[] = [];
  const adapter = createFakeAdapter({
    start: {
      events: [
        {
          kind: 'rate_limit',
          pool: 'default',
          status: 'warning',
          shortWindow: { remainingFraction: 0.22 },
        },
        { kind: 'turn_ended' },
      ],
    },
    deliver: {
      events: [{ kind: 'turn_ended' }],
    },
  });

  const basePacket: OrderPacket = {
    workflow: 'wf1',
    run: 'run1',
    step: 'builder',
    key: '',
    defDigest: 'sha256:test',
    worker: 'agent',
    owes: [{ path: 'artifact', reasons: [], judgmentRejects: 0, schemaRejects: 0 }],
    outputs: ['artifact'],
    inputs: [],
    consumes: {},
    capabilities: [],
  };
  let getOrderCalls = 0;
  const hub: HubClient = {
    async getOrder() {
      getOrderCalls += 1;
      // 1st call: initial hold; 2nd call: post-turn-1 confirm (no-submit); 3rd call: post-nudge confirm (submitted!).
      if (getOrderCalls >= 3) {
        return { order: basePacket, lease: { claimed: true, outcome: 'ok' } };
      }
      return { order: basePacket, lease: { claimed: true } };
    },
    async heartbeat() {
      return { ok: true };
    },
    async release() {
      return { ok: true, released: true };
    },
    async reportResolution() {
      return { ok: true };
    },
    async wake() {
      return { cursor: 0, changed: false };
    },
    async whatsNext() {
      return { orders: [] };
    },
    async presencePing() {
      return { ok: true };
    },
    async getRosters() {
      return { global: {}, crews: [] };
    },
    async ask() {
      return { ok: true, closed: false };
    },
  } as unknown as HubClient;

  const loop = createAgentRunLoop({
    hub,
    workflow: 'wf1',
    run: 'run1',
    holder: { kind: 'exec', id: 'test-host:1' },
    origin: 'https://hub.example',
    account: 'default',
    cwd: process.cwd(),
    loadStep: async () => ({
      step: 'builder',
      brief: 'do work',
      permissions: { extensions: {} },
    }),
    resolveAdapter: () => ({ id: adapter.id, adapter, registered: [adapter.id] }),
    resolveCrewRosters: () => ({ ok: true, rosters: [] }),
    harnessAvailable: () => true,
    appendSession: () => {},
    nextAttempt: () => 1,
    sleep: (ms, signal) =>
      new Promise<void>((resolve) => {
        if (signal?.aborted) return resolve();
        const t = setTimeout(resolve, Math.min(ms, 5));
        signal?.addEventListener('abort', () => {
          clearTimeout(t);
          resolve();
        }, { once: true });
      }),
    now: () => 1_700_000_000_000,
    out: () => {},
    err: () => {},
    submitGraceMs: 0,
    confirmIntervalMs: 0,
    noSubmitNudges: 1,
    recordQuotaEvent: (snap) => recordedEvents.push(snap),
  });

  const outcome = await loop.run();
  assert.equal(outcome, 'submitted');
  assert.equal(adapter.calls.filter((c) => c.kind === 'deliver').length, 1, 'sent exactly one submit nudge');
  assert.equal(recordedEvents.length, 1, 'persisted live rate_limit telemetry');
  assert.equal(recordedEvents[0]!.shortWindow?.remainingFraction, 0.22);
});

test('shift loop backs off agent-cap-full cooldown exponentially and invokes syncQuota on cadence', async () => {
  const stateDir = tempDir('owenloop-shift-quota-');
  const cacheDir = tempDir('owenloop-shift-cache-');
  try {
    let monotonic = 0;
    let whatsNextCount = 0;
    let quotaSyncCount = 0;
    let agentRunning = true;

    const hub = {
      async wake() {
        return { cursor: 1, changed: true };
      },
      async whatsNext(params: { workflow?: string }) {
        if (params.workflow === undefined) {
          return { instances: [{ workflow: 'wf1', eligible: 1 }] };
        }
        whatsNextCount += 1;
        return {
          def: 'demo',
          orders: [
            {
              run: `run_agent_${whatsNextCount}`,
              step: 'builder',
              worker: 'agent',
              defDigest: 'sha256:abc',
            },
          ],
        };
      },
      async release() {
        return { ok: true, released: true };
      },
      async presencePing() {
        return { ok: true };
      },
    } as unknown as HubClient;

    // Seed one live agent child so agent_ceiling = 1 is occupied.
    writeFileSync(
      join(stateDir, 'run_active.json'),
      JSON.stringify({
        workflow: 'wf0',
        run: 'run_active',
        step: 'other',
        kind: 'agent-run',
        pid: 999999,
        spawnedAt: 0,
      }),
      'utf8',
    );

    const loop = createShiftLoop({
      hub,
      spawner: (() => ({ pid: 1001 })) as unknown as Parameters<typeof createShiftLoop>[0]['spawner'],
      sleep: async () => {},
      now: () => monotonic,
      monotonicNow: () => monotonic,
      out: () => {},
      err: () => {},
      cacheDir,
      stateDir,
      cap: 2,
      maxConcurrentAgents: 1,
      execReserve: 1,
      serveCrews: ['personal'],
      name: 'test-shift',
      pollIntervalMs: 1_000,
      presenceIntervalMs: 600_000,
      quotaSyncIntervalMs: 60_000,
      syncQuota: async () => {
        quotaSyncCount += 1;
      },
      isAlive: (pid) => pid === 999999 && agentRunning,
      onEvent: (ev) => {
        if (ev.type === 'order-dropped') {
          assert.equal(ev.reason, 'agent-cap-full');
        }
      },
    });

    // t=0: claims once, drops agent-cap-full -> 30s cooldown; triggers quotaSync #1.
    await loop.iterate();
    assert.equal(whatsNextCount, 1);
    assert.equal(quotaSyncCount, 1);

    // t=30_000: 1st cooldown expired -> retries, drops again -> 60s exponential cooldown (retryAt = 90_000).
    monotonic = 30_000;
    await loop.iterate();
    assert.equal(whatsNextCount, 2);

    // t=60_000: STILL suppressed by 60s backoff! Meanwhile quotaSync #2 fires.
    monotonic = 60_000;
    await loop.iterate();
    assert.equal(whatsNextCount, 2, 'second release backed off to 60s instead of churning every 30s');
    assert.equal(quotaSyncCount, 2);

    // t=89_999: still suppressed.
    monotonic = 89_999;
    await loop.iterate();
    assert.equal(whatsNextCount, 2);

    // t=90_000: 60s backoff expired -> retries.
    monotonic = 90_000;
    await loop.iterate();
    assert.equal(whatsNextCount, 3);

    // Now free the agent slot -> cooldown clears immediately without waiting for backoff!
    agentRunning = false;
    monotonic = 90_001;
    await loop.iterate();
    assert.equal(whatsNextCount, 4, 'freeing an agent slot clears capacity cooldown immediately');
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('audit regression: antigravity auth-error recovery, expired resetsAt, cooldown preservation, and tightened regex', async () => {
  const dir = tempDir('owenloop-audit-regressions-');
  try {
    const path = join(dir, 'quota-cache.json');
    const now = Date.parse('2026-12-15T06:00:00Z');

    // Finding #1: default auth-error cleared immediately when concrete healthy probe arrives.
    mergeQuotaSnapshots(
      path,
      [{ harness: 'antigravity', pool: 'default', status: 'auth-error', observedAt: now - 5_000, source: 'probe', detail: 'login required' }],
      now - 5_000,
    );
    mergeQuotaSnapshots(
      path,
      [{ harness: 'antigravity', pool: 'gemini', status: 'ok', longWindow: { remainingFraction: 0.6 }, observedAt: now, source: 'probe' }],
      now,
    );
    const recoveredCache = readQuotaCache(path);
    assert.equal(recoveredCache.pools[quotaPoolKey('antigravity', 'default')], undefined);

    // Finding #2: expired shortWindow is dropped on partial merge and ignored during gating.
    mergeQuotaSnapshots(
      path,
      [{
        harness: 'claude-code',
        pool: 'default',
        status: 'exhausted',
        shortWindow: { remainingFraction: 0, resetsAt: now - 1_000 },
        observedAt: now - 2_000,
        source: 'live-event',
      }],
      now - 2_000,
    );
    mergeQuotaSnapshots(
      path,
      [{
        harness: 'claude-code',
        pool: 'default',
        status: 'ok',
        longWindow: { remainingFraction: 0.8, resetsAt: now + 86_400_000 },
        observedAt: now,
        source: 'live-event',
      }],
      now,
    );
    const mergedClaude = readQuotaCache(path).pools[quotaPoolKey('claude-code', 'default')];
    assert.equal(mergedClaude?.shortWindow, undefined, 'expired 5h window was dropped instead of carried forward');
    assert.equal(mergedClaude?.longWindow?.remainingFraction, 0.8);

    // Finding #7: active inference cooldown survives a background probe reporting status: ok.
    recordPoolCooldown(path, 'antigravity', 'gemini', now + 120_000, 'HTTP 429', now);
    mergeQuotaSnapshots(
      path,
      [{ harness: 'antigravity', pool: 'gemini', status: 'ok', longWindow: { remainingFraction: 0.6 }, observedAt: now + 1_000, source: 'probe' }],
      now + 1_000,
    );
    const afterProbe = readQuotaCache(path).pools[quotaPoolKey('antigravity', 'gemini')];
    assert.equal(afterProbe?.cooldownUntil, now + 120_000, 'active cooldown preserved across healthy probe');

    // Finding #7b: tightened rate-limit regex ignores unrelated "context window exhausted".
    const { isQuotaOrRateLimitError } = await import('../src/harness/quota.ts');
    assert.equal(isQuotaOrRateLimitError('context window exhausted'), false);
    assert.equal(isQuotaOrRateLimitError('retry budget exhausted'), false);
    assert.equal(isQuotaOrRateLimitError('HTTP 429 Too Many Requests'), true);
    assert.equal(isQuotaOrRateLimitError('quota exhausted for model'), true);

    // Finding #5b/c: Codex weekly exhaustion picks weekly resetsAt (not 5h resetsAt).
    const weeklyExhausted = parseCodexRateLimits(
      {
        ordinaryUsageAllowed: false,
        rateLimitsByLimitId: {
          other: { limitId: 'other', primary: { usedPercent: 10, resetsAt: 1797310000, windowDurationMins: 300 } },
          codex: {
            limitId: 'codex',
            primary: { usedPercent: 20, resetsAt: 1797310000, windowDurationMins: 300 },
            secondary: { usedPercent: 100, resetsAt: 1797700000, windowDurationMins: 10080 },
          },
        },
      },
      'probe',
      now,
    );
    const codexSnap = weeklyExhausted.find((s) => s.pool === 'codex');
    assert.equal(codexSnap?.cooldownUntil, 1797700000 * 1_000);
    const multiBucketNotif = mapNotification('account/rateLimits/updated', {
      rateLimitsByLimitId: {
        other: { limitId: 'other', primary: { usedPercent: 5, resetsAt: 1797310000, windowDurationMins: 300 } },
        codex: { limitId: 'codex', primary: { usedPercent: 40, resetsAt: 1797310000, windowDurationMins: 300 } },
      },
    });
    assert.ok(multiBucketNotif !== undefined && multiBucketNotif.kind === 'rate_limit');
    assert.equal(multiBucketNotif.pool, 'codex');

    // Finding #9: Claude overage routes to 'overage' pool and windowless allowed returns undefined.
    assert.equal(mapClaudeRateLimitEvent({ status: 'allowed', rateLimitType: 'five_hour' }), undefined);
    const overage = mapClaudeRateLimitEvent({ status: 'allowed_warning', rateLimitType: 'overage', utilization: 0.9 });
    assert.equal(overage?.pool, 'overage');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('audit regression: nudgeNoSubmit persistence failure tears down live session via adapter.stop', async () => {
  const adapter = createFakeAdapter({
    start: { events: [{ kind: 'turn_ended' }] },
    deliver: { events: [{ kind: 'turn_ended' }] },
  });
  const basePacket: OrderPacket = {
    workflow: 'wf1',
    run: 'run1',
    step: 'builder',
    key: '',
    defDigest: 'sha256:test',
    worker: 'agent',
    owes: [{ path: 'artifact', reasons: [], judgmentRejects: 0, schemaRejects: 0 }],
    outputs: ['artifact'],
    inputs: [],
    consumes: {},
    capabilities: [],
  };
  const hub: HubClient = {
    async getOrder() {
      return { order: basePacket, lease: { claimed: true } };
    },
    async heartbeat() {
      return { ok: true };
    },
    async release() {
      return { ok: true, released: true };
    },
    async reportResolution() {
      return { ok: true };
    },
    async wake() {
      return { cursor: 0, changed: false };
    },
    async whatsNext() {
      return { orders: [] };
    },
    async presencePing() {
      return { ok: true };
    },
    async getRosters() {
      return { global: {}, crews: [] };
    },
    async ask() {
      return { ok: true, closed: false };
    },
  } as unknown as HubClient;

  let activeWrites = 0;
  const loop = createAgentRunLoop({
    hub,
    workflow: 'wf1',
    run: 'run1',
    holder: { kind: 'exec', id: 'test-host:1' },
    origin: 'https://hub.example',
    account: 'default',
    cwd: process.cwd(),
    loadStep: async () => ({
      step: 'builder',
      brief: 'do work',
      permissions: { extensions: {} },
    }),
    resolveAdapter: () => ({ id: adapter.id, adapter, registered: [adapter.id] }),
    resolveCrewRosters: () => ({ ok: true, rosters: [] }),
    harnessAvailable: () => true,
    appendSession: (rec) => {
      if (rec.status === 'active') {
        activeWrites += 1;
        if (activeWrites === 2) throw new Error('disk full');
      }
    },
    nextAttempt: () => 1,
    sleep: (ms, signal) =>
      new Promise<void>((resolve) => {
        if (signal?.aborted) return resolve();
        const t = setTimeout(resolve, Math.min(ms, 5));
        signal?.addEventListener('abort', () => {
          clearTimeout(t);
          resolve();
        }, { once: true });
      }),
    now: () => 1_700_000_000_000,
    out: () => {},
    err: () => {},
    submitGraceMs: 0,
    confirmIntervalMs: 0,
    noSubmitNudges: 1,
  });

  assert.equal(await loop.run(), 'session-store-failed');
  assert.equal(adapter.calls.filter((c) => c.kind === 'stop').length, 1, 'adapter.stop called on nudge persistence failure');
});

test('probeInstalledQuotas short-circuits when signal is already aborted and probeAntigravityQuota strips OWENLOOP_* env', async () => {
  const dir = tempDir('owenloop-agy-env-');
  try {
    const aborted = new AbortController();
    aborted.abort();
    let probeCalled = false;
    const res = await probeInstalledQuotas(
      [
        {
          id: 'fake-probe',
          available: () => true,
          probeQuota: async () => {
            probeCalled = true;
            return [];
          },
        } as unknown as Parameters<typeof probeInstalledQuotas>[0][number],
      ],
      { env: process.env, cachePath: join(dir, 'aborted-cache.json'), signal: aborted.signal },
    );
    assert.equal(probeCalled, false, 'already-aborted signal skips adapter probes');
    assert.deepEqual(res.snapshots, []);

    // Verify probeAntigravityQuota strips OWENLOOP_TOKEN before spawning the CLI binary.
    const fakeBin = join(dir, 'fake-agy');
    writeFileSync(
      fakeBin,
      [
        '#!/bin/sh',
        'if [ -n "$OWENLOOP_TOKEN" ] || [ -n "$OWENLOOP_SECRET_TEST" ]; then',
        '  echo "leaked env" >&2',
        '  exit 2',
        'fi',
        'printf \'{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-weekly","window":"weekly","remaining_fraction":0.5}]}]}}}\'',
      ].join('\n'),
      'utf8',
    );
    chmodSync(fakeBin, 0o755);
    const snaps = await probeAntigravityQuota(undefined, {
      PATH: process.env['PATH'] ?? '/usr/bin:/bin',
      OWENLOOP_ANTIGRAVITY_BIN: fakeBin,
      OWENLOOP_TOKEN: 'secret-hub-token',
      OWENLOOP_SECRET_TEST: 'should-not-leak',
    });
    assert.equal(snaps.length, 1);
    assert.equal(snaps[0]!.harness, 'antigravity');
    assert.equal(snaps[0]!.pool, 'gemini');
    assert.equal(snaps[0]!.status, 'ok');
    assert.equal(snaps[0]!.longWindow?.remainingFraction, 0.5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unobserved pools score below healthy probed pools, auth errors hard-gate immediately and suppress submit nudges', async () => {
  const dir = tempDir('owenloop-auth-gate-');
  try {
    const cachePath = join(dir, 'quota-cache.json');
    const now = Date.parse('2026-12-15T15:00:00Z');
    const candidates = [
      { harness: 'antigravity', model: 'gemini-4-neon', effort: 'xhigh' },
      { harness: 'claude-code', model: 'claude-opus-5', effort: 'xhigh' },
    ];
    const poolForCandidate = (c: { harness: string; model: string }) =>
      c.harness === 'antigravity' ? antigravityQuotaPoolForModel(c.model) : claudeQuotaPoolForModel(c.model);

    // 1) Healthy antigravity/gemini (24% vs 20% floor -> score ~0.20) beats unobserved claude-code (0.15).
    mergeQuotaSnapshots(
      cachePath,
      [
        {
          harness: 'antigravity',
          pool: 'gemini',
          status: 'ok',
          shortWindow: { remainingFraction: 0.93, resetsAt: now + 4 * 3_600_000 },
          longWindow: { remainingFraction: 0.24, resetsAt: now + 2 * 86_400_000 },
          observedAt: now,
          source: 'probe',
        },
      ],
      now,
    );
    const pickHealthy = selectCandidateWithQuota({
      candidates,
      stepHarness: undefined,
      isAvailable: () => true,
      poolForCandidate,
      cache: readQuotaCache(cachePath),
      config: {
        policy: 'quota-balanced',
        pools: { 'antigravity/gemini': { minWeeklyRemaining: 0.20 } },
      },
      now,
    });
    assert.equal(pickHealthy.outcome.kind, 'selected');
    assert.equal(pickHealthy.outcome.candidate.harness, 'antigravity');

    // 2) recordPoolAuthError hard-gates claude-code across all sub-pools immediately.
    assert.equal(isAuthError('assistant error: authentication_failed'), true);
    assert.equal(isAuthError('Not logged in · Please run /login'), true);
    recordPoolAuthError(cachePath, 'claude-code', 'authentication_failed', now);
    const pickAfterAuthErr = selectCandidateWithQuota({
      candidates: [candidates[1]!, candidates[0]!],
      stepHarness: undefined,
      isAvailable: () => true,
      poolForCandidate,
      cache: readQuotaCache(cachePath),
      config: { policy: 'quota-balanced' },
      now,
    });
    assert.equal(pickAfterAuthErr.outcome.kind, 'selected');
    assert.equal(pickAfterAuthErr.outcome.candidate.harness, 'antigravity');
    assert.match(pickAfterAuthErr.reason, /skipped claude-code/);

    // 3) In agent loop, an assistant authentication_failed error records auth-error and does NOT send a submit nudge.
    const authErrors: Array<{ harness: string; detail: string }> = [];
    const adapter = createFakeAdapter({
      start: {
        events: [
          { kind: 'progress', text: 'assistant error: authentication_failed', failure: 'authentication_failed' },
          { kind: 'turn_ended' },
        ],
      },
      deliver: { events: [{ kind: 'turn_ended' }] },
    });
    const packet: OrderPacket = {
      workflow: 'wf_auth',
      run: 'run_auth',
      step: 'panel-a',
      key: '',
      defDigest: 'sha256:test',
      worker: 'agent',
      owes: [{ path: 'architectureA', reasons: [], judgmentRejects: 0, schemaRejects: 0 }],
      outputs: ['architectureA'],
      inputs: [],
      consumes: {},
      capabilities: [],
    };
    const hub: HubClient = {
      async getOrder() { return { order: packet, lease: { claimed: true } }; },
      async heartbeat() { return { ok: true }; },
      async release() { return { ok: true, released: true }; },
      async reportResolution() { return { ok: true }; },
      async wake() { return { cursor: 0, changed: false }; },
      async whatsNext() { return { orders: [] }; },
      async presencePing() { return { ok: true }; },
      async getRosters() { return { global: {}, crews: [] }; },
      async ask() { return { ok: true, closed: false }; },
    } as unknown as HubClient;
    const loop = createAgentRunLoop({
      hub,
      workflow: 'wf_auth',
      run: 'run_auth',
      holder: { kind: 'exec', id: 'test-host:1' },
      origin: 'https://hub.example',
      account: 'default',
      cwd: dir,
      loadStep: async () => ({ step: 'panel-a', brief: 'do work', permissions: { extensions: {} } }),
      resolveAdapter: () => ({ id: adapter.id, adapter, registered: [adapter.id] }),
      resolveCrewRosters: () => ({ ok: true, rosters: [] }),
      harnessAvailable: () => true,
      appendSession: () => {},
      nextAttempt: () => 1,
      sleep: async () => {},
      now: () => now,
      out: () => {},
      err: () => {},
      submitGraceMs: 0,
      confirmIntervalMs: 0,
      noSubmitNudges: 1,
      recordQuotaAuthError: (harness, detail) => authErrors.push({ harness, detail }),
    });
    assert.equal(await loop.run(), 'no-submit');
    assert.equal(adapter.calls.filter((c) => c.kind === 'deliver').length, 0, 'no submit nudge sent after auth error');
    assert.equal(authErrors.length, 1);
    assert.equal(authErrors[0]!.harness, adapter.id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rework reuses prior auto-provisioned workflow workdir so sessions resume natively instead of cold-replaying', async () => {
  const dir = tempDir('owenloop-rework-cwd-');
  try {
    const prevRunDir = join(dir, 'run_1');
    const nextRunDir = join(dir, 'run_2');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(prevRunDir, { recursive: true });
    mkdirSync(nextRunDir, { recursive: true });

    const adapter = createFakeAdapter({
      deliver: { events: [{ kind: 'turn_ended' }] },
      start: { events: [{ kind: 'turn_ended' }] },
    });
    const packet: OrderPacket = {
      workflow: 'wf_rework',
      run: 'run_2',
      step: 'pstack-work-plan',
      key: '',
      defDigest: 'sha256:test',
      worker: 'agent',
      owes: [{ path: 'executionPackage', reasons: [{ by: 'audit', text: 'fix ledger', at: 200, action: 'reject', kind: 'judgment' }], judgmentRejects: 1, schemaRejects: 0 }],
      outputs: ['executionPackage'],
      inputs: [],
      consumes: {},
      capabilities: [],
    };
    let getOrderCalls = 0;
    const hub: HubClient = {
      async getOrder() {
        getOrderCalls += 1;
        return getOrderCalls >= 2
          ? { order: packet, lease: { claimed: true, outcome: 'ok' } }
          : { order: packet, lease: { claimed: true } };
      },
      async heartbeat() { return { ok: true }; },
      async release() { return { ok: true, released: true }; },
      async reportResolution() { return { ok: true }; },
      async wake() { return { cursor: 0, changed: false }; },
      async whatsNext() { return { orders: [] }; },
      async presencePing() { return { ok: true }; },
      async getRosters() { return { global: {}, crews: [] }; },
      async ask() { return { ok: true, closed: false }; },
    } as unknown as HubClient;

    const loop = createAgentRunLoop({
      hub,
      workflow: 'wf_rework',
      run: 'run_2',
      holder: { kind: 'exec', id: 'test-host:1' },
      origin: 'https://hub.example',
      account: 'default',
      cwd: nextRunDir,
      isReusableAutoWorkdir: (d) => d.startsWith(dir),
      loadStep: async () => ({ step: 'pstack-work-plan', brief: 'plan', permissions: { extensions: {} } }),
      resolveAdapter: () => ({ id: adapter.id, adapter, registered: [adapter.id] }),
      resolveCrewRosters: () => ({ ok: true, rosters: [] }),
      harnessAvailable: () => true,
      appendSession: () => {},
      nextAttempt: () => 2,
      latestSession: () => ({
        workflow: 'wf_rework',
        run: 'run_1',
        step: 'pstack-work-plan',
        key: '',
        order: 'wf_rework/run_1',
        attempt: 1,
        harness: adapter.id,
        pid: 123,
        token: 'sess-prev-token',
        cwd: prevRunDir,
        status: 'turn-ended',
        createdAt: 100,
        updatedAt: 150,
      }),
      sleep: async () => {},
      now: () => 300,
      out: () => {},
      err: () => {},
      submitGraceMs: 0,
      confirmIntervalMs: 0,
    });

    assert.equal(await loop.run(), 'submitted');
    assert.equal(adapter.calls.filter((c) => c.kind === 'deliver').length, 1, 'resumed prior session via deliver');
    assert.equal(adapter.calls.filter((c) => c.kind === 'start').length, 0, 'did not cold-replay');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('healthy live-event on pool default clears an earlier auth-error cooldown immediately', () => {
  const dir = tempDir('owenloop-auth-clear-default-');
  try {
    const cacheFile = join(dir, 'quota-cache.json');
    const now = 1_000_000;
    recordPoolAuthError(cacheFile, 'fake-cli', 'authentication_failed', now);
    const before = readQuotaCache(cacheFile);
    const beforeSnap = before.pools['fake-cli::default'];
    assert.equal(beforeSnap?.status, 'auth-error');
    assert.ok((beforeSnap?.cooldownUntil ?? 0) > now);

    // Re-authenticated live event arrives on the same `default` pool.
    mergeQuotaSnapshots(cacheFile, [{
      harness: 'fake-cli',
      pool: 'default',
      status: 'ok',
      shortWindow: { remainingFraction: 0.95, resetsAt: now + 3_600_000, windowMs: 18_000_000 },
      observedAt: now + 5_000,
      source: 'live-event',
    }], now + 5_000);
    const after = readQuotaCache(cacheFile);
    const afterSnap = after.pools['fake-cli::default'];
    assert.equal(afterSnap?.status, 'ok');
    assert.equal(afterSnap?.cooldownUntil, undefined, 'healthy live-event must clear auth-error cooldown');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sweepWorkDirs protects reused prior run directory while a rework run is live and isSafeReusableAutoWorkdir refuses symlinks', async () => {
  const { mkdirSync, symlinkSync, utimesSync, existsSync } = await import('node:fs');
  const { isSafeReusableAutoWorkdir, sweepWorkDirs } = await import('../src/agent/workdir.ts');
  const { appendSession } = await import('../src/harness/session-store.ts');
  const dir = tempDir('owenloop-reused-workdir-safe-');
  try {
    const workRoot = join(dir, 'work');
    const wfRoot = join(workRoot, 'wf_1');
    const run1Dir = join(wfRoot, 'run_1');
    const outsideDir = join(dir, 'outside');
    const symlinkEscape = join(wfRoot, 'run_link');
    mkdirSync(run1Dir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, symlinkEscape);

    assert.equal(isSafeReusableAutoWorkdir(run1Dir, wfRoot), true);
    assert.equal(isSafeReusableAutoWorkdir(symlinkEscape, wfRoot), false);

    // Make run_1 directory appear older than TTL (2 hours ago).
    const oldTime = new Date(Date.now() - 2 * 3_600_000);
    utimesSync(run1Dir, oldTime, oldTime);

    // Record live rework run `run_2` using `run_1`'s directory.
    const sessionsFile = join(dir, 'sessions.jsonl');
    appendSession(sessionsFile, {
      workflow: 'wf_1',
      run: 'run_2',
      step: 'plan',
      key: '',
      order: 'wf_1/run_2',
      attempt: 2,
      harness: 'fake-cli',
      pid: process.pid,
      token: 'tok-2',
      cwd: run1Dir,
      status: 'active',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const removed = sweepWorkDirs({
      workRoot,
      workflows: new Set(['wf_1']),
      openRunIds: new Set(['run_2']),
      liveRunIds: new Set(['run_2']),
      now: Date.now(),
      ttlMs: 3_600_000,
      sessionsFile,
    });
    assert.deepEqual(removed, []);
    assert.equal(existsSync(run1Dir), true, 'reused workdir must not be reaped while rework run_2 is live');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('quota-balanced preserves final-hours burn-down urgency without distorting behind-pace pools or 5h damping', () => {
  const now = Date.parse('2026-12-23T12:00:00Z');
  const candidates = [
    { harness: 'codex', model: 'gpt-5.6-sol', effort: 'high' },
    { harness: 'antigravity', model: 'claude-opus-5-5', effort: 'high' },
    { harness: 'antigravity', model: 'gemini-4-neon', effort: 'high' },
  ] as const;
  const poolForCandidate = (c: { harness: string; model: string }) =>
    c.harness === 'antigravity' ? antigravityQuotaPoolForModel(c.model) : codexQuotaPoolForModel(c.model);
  const config = { policy: 'quota-balanced' as const, hysteresis: 0.10, weeklyBurnDownMs: 12 * 3_600_000 };
  const resolvedCfg = resolveCandidateSelectionConfig(config);

  const makeCache = (geminiRem: number, geminiResetMs: number) => ({
    version: 1 as const,
    pools: {
      [quotaPoolKey('codex', 'codex')]: {
        harness: 'codex',
        pool: 'codex',
        status: 'ok' as const,
        shortWindow: { remainingFraction: 1.0, resetsAt: now + 4 * 3_600_000 },
        longWindow: { remainingFraction: 0.85, resetsAt: now + 4.5 * 86_400_000 },
        observedAt: now - 5_000,
        source: 'probe' as const,
      },
      [quotaPoolKey('antigravity', '3p')]: {
        harness: 'antigravity',
        pool: '3p',
        status: 'ok' as const,
        shortWindow: { remainingFraction: 1.0, resetsAt: now + 4 * 3_600_000 },
        longWindow: { remainingFraction: 0.72, resetsAt: now + 4.5 * 86_400_000 },
        observedAt: now - 5_000,
        source: 'probe' as const,
      },
      [quotaPoolKey('antigravity', 'gemini')]: {
        harness: 'antigravity',
        pool: 'gemini',
        status: 'ok' as const,
        shortWindow: { remainingFraction: 1.0, resetsAt: now + 4 * 3_600_000 },
        longWindow: { remainingFraction: geminiRem, resetsAt: now + geminiResetMs },
        observedAt: now - 5_000,
        source: 'probe' as const,
      },
    },
  });

  // 1) 4% remaining with 2h to reset outranks healthy multi-day pools (85%/4.5d at slot 0 with 0.10 hysteresis).
  const pick4pct2h = selectCandidateWithQuota({
    candidates,
    stepHarness: undefined,
    isAvailable: () => true,
    poolForCandidate,
    cache: makeCache(0.04, 2 * 3_600_000),
    config,
    now,
  });
  assert.equal(pick4pct2h.outcome.kind, 'selected');
  assert.equal(pick4pct2h.outcome.candidate.model, 'gemini-4-neon');

  // 2) 2% remaining with 90m to reset outranks healthy multi-day pools (85%/4.5d with 0.10 hysteresis).
  const pick2pct90m = selectCandidateWithQuota({
    candidates,
    stepHarness: undefined,
    isAvailable: () => true,
    poolForCandidate,
    cache: makeCache(0.02, 90 * 60_000),
    config,
    now,
  });
  assert.equal(pick2pct90m.outcome.kind, 'selected');
  assert.equal(pick2pct90m.outcome.candidate.model, 'gemini-4-neon');

  // 3) Monotonicity: for equal remaining fraction (4%), 2h left scores strictly higher than 6h left.
  const score4pct2h = computeBalancedScore(
    {
      harness: 'antigravity',
      pool: 'gemini',
      status: 'ok',
      shortWindow: { remainingFraction: 1.0, resetsAt: now + 4 * 3_600_000 },
      longWindow: { remainingFraction: 0.04, resetsAt: now + 2 * 3_600_000 },
      observedAt: now,
      source: 'probe',
    },
    false,
    2,
    3,
    now,
    resolvedCfg,
  );
  const score4pct6h = computeBalancedScore(
    {
      harness: 'antigravity',
      pool: 'gemini',
      status: 'ok',
      shortWindow: { remainingFraction: 1.0, resetsAt: now + 4 * 3_600_000 },
      longWindow: { remainingFraction: 0.04, resetsAt: now + 6 * 3_600_000 },
      observedAt: now,
      source: 'probe',
    },
    false,
    2,
    3,
    now,
    resolvedCfg,
  );
  assert.ok(score4pct2h > score4pct6h + 1.0, `expected 4%/2h (${score4pct2h}) >> 4%/6h (${score4pct6h})`);

  // 4) Behind-pace pool (2% with 10h remaining: pace ~= 0.336 <= 1) does NOT outrank healthy multi-day pool.
  const pick2pct10h = selectCandidateWithQuota({
    candidates,
    stepHarness: undefined,
    isAvailable: () => true,
    poolForCandidate,
    cache: makeCache(0.02, 10 * 3_600_000),
    config,
    now,
  });
  assert.equal(pick2pct10h.outcome.kind, 'selected');
  assert.equal(pick2pct10h.outcome.candidate.harness, 'codex');

  // 5) 5h burst damping still reduces score even inside weekly burn-down.
  const scoreHealthy5h = computeBalancedScore(
    {
      harness: 'antigravity',
      pool: 'gemini',
      status: 'ok',
      shortWindow: { remainingFraction: 0.95, resetsAt: now + 4 * 3_600_000 },
      longWindow: { remainingFraction: 0.04, resetsAt: now + 2 * 3_600_000 },
      observedAt: now,
      source: 'probe',
    },
    false,
    2,
    3,
    now,
    resolvedCfg,
  );
  const scoreLow5h = computeBalancedScore(
    {
      harness: 'antigravity',
      pool: 'gemini',
      status: 'ok',
      shortWindow: { remainingFraction: 0.12, resetsAt: now + 4 * 3_600_000 },
      longWindow: { remainingFraction: 0.04, resetsAt: now + 2 * 3_600_000 },
      observedAt: now,
      source: 'probe',
    },
    false,
    2,
    3,
    now,
    resolvedCfg,
  );
  assert.ok(scoreHealthy5h > scoreLow5h, `expected healthy 5h (${scoreHealthy5h}) > damped 5h (${scoreLow5h})`);
});

test('quota-balanced hard-gates 0% weekly pools (fresh, stale-with-future-resetsAt, and inside burn-down), scores 0, and recovers after resetsAt', () => {
  const now = Date.parse('2026-12-23T12:00:00Z');
  const candidates = [
    { harness: 'antigravity', model: 'claude-opus-5-5', effort: 'high' },
    { harness: 'codex', model: 'gpt-5.6-sol', effort: 'high' },
  ] as const;
  const poolForCandidate = (c: { harness: string; model: string }) =>
    c.harness === 'antigravity' ? antigravityQuotaPoolForModel(c.model) : codexQuotaPoolForModel(c.model);
  const config = {
    policy: 'quota-balanced' as const,
    hysteresis: 0.10,
    staleAfterMs: 15 * 60_000,
    weeklyBurnDownMs: 12 * 3_600_000,
  };

  // 1) Fresh 0% weekly pool at slot 0 (with 100% 5h, status:'ok', and inside weeklyBurnDownMs where effLongFloor===0)
  //    is hard-gated ineligible, scores 0, and is skipped in favor of a soft-reserved pool with >0% remaining.
  const freshZeroCache = {
    version: 1 as const,
    pools: {
      [quotaPoolKey('antigravity', '3p')]: {
        harness: 'antigravity',
        pool: '3p',
        status: 'ok' as const,
        shortWindow: { remainingFraction: 1.0, resetsAt: now + 4 * 3_600_000 },
        longWindow: { remainingFraction: 0, resetsAt: now + 6 * 3_600_000 },
        observedAt: now - 10_000,
        source: 'probe' as const,
      },
      [quotaPoolKey('codex', 'codex')]: {
        harness: 'codex',
        pool: 'codex',
        status: 'warning' as const,
        shortWindow: { remainingFraction: 0.5, resetsAt: now + 4 * 3_600_000 },
        longWindow: { remainingFraction: 0.04, resetsAt: now + 3 * 86_400_000 },
        observedAt: now - 10_000,
        source: 'probe' as const,
      },
    },
  };
  const freshPick = selectCandidateWithQuota({
    candidates,
    stepHarness: undefined,
    isAvailable: () => true,
    poolForCandidate,
    cache: freshZeroCache,
    config,
    now,
  });
  assert.equal(freshPick.outcome.kind, 'selected');
  assert.equal(freshPick.outcome.candidate.harness, 'codex', 'must prefer soft-reserved pool over 0% weekly pool');
  const zeroEval = freshPick.evaluations.find((e) => e.candidate.harness === 'antigravity')!;
  assert.equal(zeroEval.eligible, false);
  assert.equal(zeroEval.gateKind, 'hard');
  assert.equal(zeroEval.score, 0, 'exhausted 0% pool must score 0 without hysteresis bonus');

  // 2) Stale-observed (> staleAfterMs) 0% weekly pool with future resetsAt and NO cooldownUntil
  //    remains non-stale and hard-gated ineligible (never fails open to score 0.5+hysteresis)
  //    in favor of even an unobserved pool.
  const resetsAt = now + 2 * 86_400_000;
  const staleZeroCache = {
    version: 1 as const,
    pools: {
      [quotaPoolKey('antigravity', '3p')]: {
        harness: 'antigravity',
        pool: '3p',
        status: 'exhausted' as const,
        longWindow: { remainingFraction: 0, resetsAt },
        observedAt: now - 60 * 60_000, // 60m old > 15m staleAfterMs, no cooldownUntil
        source: 'probe' as const,
      },
    },
  };
  const stalePick = selectCandidateWithQuota({
    candidates,
    stepHarness: undefined,
    isAvailable: () => true,
    poolForCandidate,
    cache: staleZeroCache,
    config,
    now,
  });
  assert.equal(stalePick.outcome.kind, 'selected');
  assert.equal(stalePick.outcome.candidate.harness, 'codex', 'stale-observed 0% weekly pool with future resetsAt must be skipped for unobserved pool');
  const staleZeroEval = stalePick.evaluations.find((e) => e.candidate.harness === 'antigravity')!;
  assert.equal(staleZeroEval.stale, false);
  assert.equal(staleZeroEval.eligible, false);
  assert.equal(staleZeroEval.gateKind, 'hard');
  assert.equal(staleZeroEval.score, 0);

  // 3) Once resetsAt passes, the expired 0% window is dropped and the pool recovers cleanly.
  const recoveredPick = selectCandidateWithQuota({
    candidates,
    stepHarness: undefined,
    isAvailable: () => true,
    poolForCandidate,
    cache: staleZeroCache,
    config,
    now: resetsAt + 1_000,
  });
  assert.equal(recoveredPick.outcome.kind, 'selected');
  const recoveredEval = recoveredPick.evaluations.find((e) => e.candidate.harness === 'antigravity')!;
  assert.equal(recoveredEval.eligible, true);
  assert.equal(recoveredEval.gateKind, undefined);

  // 4) When ALL pools are hard-gated and one pool has 0% weekly inside burn-down (resetsAt in 10h)
  //    while another has 0% 5h resetting in 30m, recoveryTime includes the 0% weekly blocker and picks the 30m pool.
  const allHardGatedCache = {
    version: 1 as const,
    pools: {
      [quotaPoolKey('antigravity', '3p')]: {
        harness: 'antigravity',
        pool: '3p',
        status: 'exhausted' as const,
        shortWindow: { remainingFraction: 1.0, resetsAt: now + 10 * 60_000 },
        longWindow: { remainingFraction: 0, resetsAt: now + 10 * 3_600_000 }, // inside 12h burn-down -> effLongFloor === 0
        observedAt: now - 5_000,
        source: 'probe' as const,
      },
      [quotaPoolKey('codex', 'codex')]: {
        harness: 'codex',
        pool: 'codex',
        status: 'exhausted' as const,
        shortWindow: { remainingFraction: 0, resetsAt: now + 30 * 60_000 },
        longWindow: { remainingFraction: 0.5, resetsAt: now + 4 * 86_400_000 },
        observedAt: now - 5_000,
        source: 'probe' as const,
      },
    },
  };
  const allHardPick = selectCandidateWithQuota({
    candidates,
    stepHarness: undefined,
    isAvailable: () => true,
    poolForCandidate,
    cache: allHardGatedCache,
    config,
    now,
  });
  assert.equal(allHardPick.allGated, true);
  assert.equal(allHardPick.outcome.kind, 'selected');
  assert.equal(allHardPick.outcome.candidate.harness, 'codex', 'must fail open to 30m recovery pool rather than 10h 0% weekly burn-down pool');
});
