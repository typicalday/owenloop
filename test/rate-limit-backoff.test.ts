import assert from 'node:assert/strict';
import { test } from 'node:test';

import { computeRateLimitBackoffMs, parseRetryAfterHeaderMs } from '../src/rate-limit-backoff.ts';

test('parseRetryAfterHeaderMs parses delta-seconds, HTTP-date, and rejects invalid headers', () => {
  assert.equal(parseRetryAfterHeaderMs(null), undefined);
  assert.equal(parseRetryAfterHeaderMs(''), undefined);
  assert.equal(parseRetryAfterHeaderMs('not-a-date'), undefined);
  assert.equal(parseRetryAfterHeaderMs('0'), 0);
  assert.equal(parseRetryAfterHeaderMs('17'), 17_000);
  assert.equal(parseRetryAfterHeaderMs('1.5'), 1_500);
  const now = Date.parse('2026-12-12T19:00:00Z');
  assert.equal(parseRetryAfterHeaderMs('Sat, 12 Dec 2026 19:00:12 GMT', now), 12_000);
  assert.equal(parseRetryAfterHeaderMs('Sat, 12 Dec 2026 18:59:50 GMT', now), 0);
});

test('computeRateLimitBackoffMs doubles exponentially up to maxMs and honors explicit Retry-After', () => {
  assert.equal(computeRateLimitBackoffMs({ attempt: 1, baseMs: 5_000, maxMs: 300_000, random: () => 0 }), 5_000);
  assert.equal(computeRateLimitBackoffMs({ attempt: 2, baseMs: 5_000, maxMs: 300_000, random: () => 0 }), 10_000);
  assert.equal(computeRateLimitBackoffMs({ attempt: 3, baseMs: 5_000, maxMs: 300_000, random: () => 0 }), 20_000);
  assert.equal(computeRateLimitBackoffMs({ attempt: 10, baseMs: 5_000, maxMs: 300_000, random: () => 0 }), 300_000);

  // Larger server Retry-After always wins over smaller exponential growth (never capped by maxMs).
  assert.equal(
    computeRateLimitBackoffMs({ attempt: 1, baseMs: 5_000, maxMs: 300_000, retryAfterMs: 420_000, random: () => 0 }),
    420_000,
  );
  // Larger exponential backoff wins over a smaller Retry-After on repeated 429s.
  assert.equal(
    computeRateLimitBackoffMs({ attempt: 3, baseMs: 5_000, maxMs: 300_000, retryAfterMs: 2_000, random: () => 0 }),
    20_000,
  );
  // Explicit Retry-After: 0 returns 0 immediately.
  assert.equal(
    computeRateLimitBackoffMs({ attempt: 4, baseMs: 5_000, maxMs: 300_000, retryAfterMs: 0, random: () => 0.9 }),
    0,
  );
});

test('computeRateLimitBackoffMs adds bounded non-negative jitter so workers never wake before Retry-After', () => {
  const floor = 10_000;
  const jittered = computeRateLimitBackoffMs({
    attempt: 2,
    baseMs: 5_000,
    maxMs: 300_000,
    retryAfterMs: 8_000,
    jitterFraction: 0.2,
    maxJitterMs: 5_000,
    random: () => 0.5,
  });
  assert.equal(jittered, floor + 1_000);

  const capped = computeRateLimitBackoffMs({
    attempt: 1,
    baseMs: 5_000,
    maxMs: 300_000,
    retryAfterMs: 100_000,
    jitterFraction: 0.2,
    maxJitterMs: 5_000,
    random: () => 1,
  });
  assert.equal(capped, 105_000);
});
