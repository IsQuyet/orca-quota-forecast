import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cyclePools, periodLabel, subscriptionWeight } from '../src/cycle.mjs';
import type { Account, Window } from '../src/types.ts';

const window = (minutes: number, usedPercent: number, resetAt: number, observedAt = Date.now()): Window => ({ label: `${minutes} minutes`, minutes, usedPercent, resetAt, observedAt });
const account = (key: string, plan: string, windows: Window[], overrides: Partial<Account> = {}): Account => ({
  key, identity: { name: key, authIndex: key }, provider: 'claude', plan, email: `${key}@example.test`, name: key, status: 'active',
  available: true, disabled: false, requiresSignIn: false, unavailable: false, quotaBlocked: false, priority: null, credits: null,
  windows, modelWindows: [], cooldowns: [], recent: [], ...overrides,
});

test('subscription multiplier reflects provider plan capacity', () => {
  assert.equal(subscriptionWeight('claude', 'Max 20x'), 20);
  assert.equal(subscriptionWeight('claude', 'Max 10x'), 10);
  assert.equal(subscriptionWeight('claude', 'Pro'), 1);
  assert.equal(subscriptionWeight('codex', 'Pro 100'), 5);
  assert.equal(subscriptionWeight('codex', 'Pro 200'), 20);
  assert.equal(subscriptionWeight('codex', 'unmapped plan'), null);
});

test('future forecast groups the same provider period and weights refill by subscription', () => {
  const now = Date.now();
  const accounts = [
    account('pro', 'Pro', [window(300, 40, now + 60 * 60_000, now), window(10080, 50, now + 6 * 86400_000, now)]),
    account('max', 'Max 20x', [window(300, 50, now + 2 * 60 * 60_000, now), window(10080, 80, now + 7 * 86400_000, now)]),
  ];
  const pools = cyclePools(accounts, 'claude', now);
  assert.deepEqual(pools.map(pool => pool.period), [300, 10080]);
  assert.equal(pools[0]!.totalWeight, 21);
  assert.ok(Math.abs(pools[0]!.points[0]!.value - ((0.6 + 20 * 0.5) / 21 * 100)) < 0.01);
  assert.equal(pools[0]!.events.length, 2);
  assert.equal(pools[0]!.events[0]!.kind, 'reset');
  assert.equal(pools[0]!.events[0]!.weight, 1);
  assert.equal(pools[1]!.events.length, 2);
  assert.equal(pools[1]!.events[0]!.at, now + 6 * 86400_000);
});

test('cooldown recovery affects only its own cycle while that cycle is still current', () => {
  const now = Date.now();
  const monthly = account('monthly', 'Max 5x', [window(43200, 60, now + 20 * 86400_000)], {
    available: false, cooldowns: [{ scope: 'credential', model: null, reason: 'cooldown', retryAt: now + 10 * 86400_000, httpStatus: 429 }],
  });
  const weekly = account('weekly', 'Max 5x', [window(10080, 60, now + 5 * 86400_000)], {
    available: false, cooldowns: [{ scope: 'credential', model: null, reason: 'cooldown', retryAt: now + 10 * 86400_000, httpStatus: 429 }],
  });
  const pools = cyclePools([monthly, weekly], 'claude', now);
  const month = pools.find(pool => pool.period === 43200)!;
  const week = pools.find(pool => pool.period === 10080)!;
  assert.deepEqual(month.events.map(event => event.kind), ['cooldown', 'reset']);
  assert.equal(month.events[0]!.at, now + 10 * 86400_000);
  assert.deepEqual(week.events, [], 'the weekly reset occurs while its credential is still cooling down');
});

test('missing quota observations are excluded while older observed windows stay charted and flagged for refresh', () => {
  const now = Date.now();
  const stale = account('stale', 'Max 20x', [window(10080, 20, now + 3 * 86400_000, now - 300_000)]);
  const [pool] = cyclePools([stale], 'claude', now);
  assert.equal(pool!.points.length, 3);
  assert.equal(pool!.staleIncluded, 1);
  assert.deepEqual(pool!.staleKeys, ['stale']);

  const missing = account('missing', 'Max 20x', [{ label: 'Weekly', minutes: 10080, usedPercent: null, observedAt: null, resetAt: null }]);
  const [emptyPool] = cyclePools([missing], 'claude', now);
  assert.equal(emptyPool!.points.length, 0);
  assert.equal(emptyPool!.excluded, 1);
});

test('period labels describe only the quota window duration', () => {
  assert.equal(periodLabel(300), '5-hour');
  assert.equal(periodLabel(10080), 'Weekly');
  assert.equal(periodLabel(43200), 'Monthly');
});

test('disabled accounts are excluded from forecast pool aggregation', () => {
  const now = Date.now();
  const active = account('active', 'Pro', [window(300, 20, now + 60 * 60_000)]);
  const off = account('off', 'Max 20x', [window(300, 100, now + 60 * 60_000)], { disabled: true, available: false });
  const [pool] = cyclePools([active, off], 'claude', now);
  assert.equal(pool!.totalWeight, 1);
  assert.equal(Math.round(pool!.points[0]!.value), 80);
});

test('exhausted weekly quota locks 5-hour capacity to zero and defers recovery to weekly reset', () => {
  const now = Date.now();
  const blocked = account('blocked', 'Max 5x', [
    window(300, 30, now + 2 * 60 * 60_000, now),
    window(10080, 100, now + 4 * 60 * 60_000, now),
  ], { available: false, quotaBlocked: true });
  const healthy = account('healthy', 'Max 5x', [
    window(300, 20, now + 3 * 60 * 60_000, now),
    window(10080, 50, now + 5 * 86400_000, now),
  ]);
  const [fiveHour] = cyclePools([blocked, healthy], 'claude', now);
  assert.equal(fiveHour!.period, 300);
  // Fixed 5h horizon; healthy recovers at 3h, blocked stays locked past 2h until weekly resets at 4h.
  assert.equal(Math.round(fiveHour!.points[0]!.value), 40);
  assert.equal(fiveHour!.events[0]!.at, now + 3 * 60 * 60_000);
  assert.equal(fiveHour!.events[1]!.at, now + 4 * 60 * 60_000);
  assert.equal(fiveHour!.points.at(-1)!.at, now + 300 * 60_000);
  assert.equal(Math.round(fiveHour!.points.at(-1)!.value), 100);
});

test('non-exhausted weekly quota keeps 5-hour window independent', () => {
  const now = Date.now();
  const lowWeekly = account('low', 'Pro', [
    window(300, 40, now + 2 * 60 * 60_000),
    window(10080, 95, now + 4 * 86400_000),
  ]);
  const [fiveHour] = cyclePools([lowWeekly], 'claude', now);
  assert.equal(Math.round(fiveHour!.points[0]!.value), 60);
  assert.equal(fiveHour!.events[0]!.at, now + 2 * 60 * 60_000);
});

test('forecast includes Team/unreported plans, infers standard window periods, and tolerates 3-minute idle cache', () => {
  const now = Date.now();
  const cachedObserved = now - 180_000;
  const teamCodex = account('team', 'Team', [
    { id: 'five_hour', label: '5 hours', usedPercent: 25, resetAt: now + 60 * 60_000, observedAt: cachedObserved },
  ], { provider: 'codex' });
  const unreportedCodex = account('unreported', '', [
    { label: 'Weekly', minutes: 10080, usedPercent: 50, resetAt: now + 86400_000, observedAt: cachedObserved },
  ], { provider: 'codex', plan: null });
  const pools = cyclePools([teamCodex, unreportedCodex], 'codex', now);
  assert.deepEqual(pools.map(p => p.period), [300, 10080]);
  assert.equal(Math.round(pools[0]!.points[0]!.value), 75);
  assert.equal(Math.round(pools[1]!.points[0]!.value), 50);
});

test('non-disabled status-limited credentials resume capacity at cycle reset', () => {
  const now = Date.now();
  const statusCooldown = account('cooling', 'Pro', [
    window(300, 100, now + 90 * 60_000),
  ], { provider: 'codex', available: false, status: 'cooldown', quotaBlocked: false });
  const [fiveHour] = cyclePools([statusCooldown], 'codex', now);
  assert.equal(Math.round(fiveHour!.points[0]!.value), 0);
  assert.equal(Math.round(fiveHour!.points.at(-1)!.value), 100);
});

test('single-period exhaustion on one credential does not zero out another period with remaining quota', () => {
  const now = Date.now();
  // Account A: 5h exhausted (available: false), Weekly still has 60% left
  const fiveHourExhausted = account('a-5h', 'Team', [
    window(300, 100, now + 90 * 60_000, now),
    window(10080, 40, now + 3 * 86400_000, now),
  ], { provider: 'codex', available: false, quotaBlocked: true });
  // Account B: 5h has 70% left, Weekly exhausted (available: false + blockedByWeekly)
  const weeklyExhausted = account('b-7d', 'Team', [
    window(300, 30, now + 60 * 60_000, now),
    window(10080, 100, now + 120 * 60_000, now),
  ], { provider: 'codex', available: false, quotaBlocked: true });

  const pools = cyclePools([fiveHourExhausted, weeklyExhausted], 'codex', now);
  const fiveHour = pools.find(p => p.period === 300)!;
  const weekly = pools.find(p => p.period === 10080)!;
  assert.equal(Math.round(fiveHour.points[0]!.value), 0);
  assert.equal(Math.round(fiveHour.points.at(-1)!.value), 100);
  assert.equal(Math.round(weekly.points[0]!.value), 30, 'weekly pool must preserve Account A 60% / 2 = 30%');
  assert.equal(Math.round(weekly.points.at(-1)!.value), 100);
});

test('cooldown lift restores credential capacity even when reset occurs before cooldown expiry or without resetAt', () => {
  const now = Date.now();
  const resetBeforeCooldown = account('r-before-c', 'Pro', [
    window(10080, 100, now + 2 * 86400_000, now),
  ], { available: false, cooldowns: [{ scope: 'credential', model: null, reason: 'cooldown', retryAt: now + 4 * 86400_000, httpStatus: 429 }] });
  const cooldownWithoutReset = { ...window(10080, 20, now, now), resetAt: null };
  const noReset = account('no-reset', 'Pro', [cooldownWithoutReset], {
    available: false, cooldowns: [{ scope: 'credential', model: null, reason: 'cooldown', retryAt: now + 3 * 86400_000, httpStatus: 429 }],
  });

  const [weekly] = cyclePools([resetBeforeCooldown, noReset], 'claude', now);
  assert.equal(Math.round(weekly!.points[0]!.value), 0);
  assert.deepEqual(weekly!.events.map(e => `${e.account}:${e.kind}`), ['no-reset@example.test:cooldown', 'r-before-c@example.test:cooldown']);
  assert.equal(Math.round(weekly!.points.at(-1)!.value), 90);
});

test('weekly exhaustion still locks 5-hour window to zero when 5-hour resetAt is missing', () => {
  const now = Date.now();
  const blockedNoReset = account('blocked-no-reset', 'Pro', [
    { label: '5 hours', minutes: 300, usedPercent: 20, resetAt: null, observedAt: now },
    window(10080, 100, now + 2 * 60 * 60_000, now),
  ], { available: false, quotaBlocked: true });
  const [fiveHour] = cyclePools([blockedNoReset], 'claude', now);
  assert.equal(Math.round(fiveHour!.points[0]!.value), 0);
  assert.equal(fiveHour!.events[0]!.kind, 'cooldown');
  assert.equal(Math.round(fiveHour!.points.at(-1)!.value), 80);
});

test('CPA unavailable routing flag does not block current unspent cycles or future reset recovery', () => {
  const now = Date.now();
  // Real CPA marks exhausted entries with unavailable: true alongside quota_blocked: true.
  const fiveHourSpent = account('cpa-5h', 'Team', [
    window(300, 100, now + 90 * 60_000, now),
    window(10080, 63, now + 3 * 86400_000, now),
  ], { provider: 'claude', available: false, quotaBlocked: true, unavailable: true });
  const weeklySpent = account('cpa-7d', 'Team', [
    window(300, 20, now + 60 * 60_000, now),
    window(10080, 100, now + 2 * 86400_000, now),
  ], { provider: 'claude', available: false, quotaBlocked: true, unavailable: true });

  const pools = cyclePools([fiveHourSpent, weeklySpent], 'claude', now);
  const fiveHour = pools.find(p => p.period === 300)!;
  const weekly = pools.find(p => p.period === 10080)!;
  assert.equal(Math.round(fiveHour.points[0]!.value), 0);
  assert.equal(fiveHour.events.length, 1);
  assert.equal(Math.round(fiveHour.points.at(-1)!.value), 50);

  // Weekly must include cpa-5h's unspent 37% right now (37 / 2 ≈ 19%) and recover both resets.
  assert.equal(Math.round(weekly.points[0]!.value), 19);
  assert.equal(weekly.events.length, 2);
  assert.equal(Math.round(weekly.points.at(-1)!.value), 100);
});

test('Antigravity model groups produce independent cycle pools per (group, period)', () => {
  const now = Date.now();
  const agyAccount1 = account('agy-1', 'Pro', [
    { id: 'gemini-300', group: 'Gemini Models', label: '5 hours', minutes: 300, usedPercent: 20, resetAt: now + 60 * 60_000, observedAt: now },
    { id: 'gemini-10080', group: 'Gemini Models', label: 'Weekly', minutes: 10080, usedPercent: 10, resetAt: now + 2 * 86400_000, observedAt: now },
    { id: 'claude-300', group: 'Claude & GPT', label: '5 hours', minutes: 300, usedPercent: 100, resetAt: now + 90 * 60_000, observedAt: now },
    { id: 'claude-10080', group: 'Claude & GPT', label: 'Weekly', minutes: 10080, usedPercent: 50, resetAt: now + 3 * 86400_000, observedAt: now },
  ], { provider: 'antigravity', available: false, quotaBlocked: true });
  const agyAccount2 = account('agy-2', 'Google AI Ultra', [
    { id: 'gemini-300', group: 'Gemini Models', label: '5 hours', minutes: 300, usedPercent: 0, resetAt: now + 60 * 60_000, observedAt: now },
    { id: 'claude-300', group: 'Claude & GPT', label: '5 hours', minutes: 300, usedPercent: 50, resetAt: now + 90 * 60_000, observedAt: now },
  ], { provider: 'antigravity', available: true });

  const pools = cyclePools([agyAccount1, agyAccount2], 'antigravity', now);
  assert.deepEqual(pools.map(p => `${p.group}:${p.period}`), [
    'Gemini Models:300',
    'Gemini Models:10080',
    'Claude & GPT:300',
    'Claude & GPT:10080',
  ]);
  const gemini5h = pools[0]!;
  const claude5h = pools[2]!;
  // Weight Pro=1, Google AI Ultra=20 -> Claude & GPT 5h = (0*1 + 50*20)/21 ≈ 48%, Gemini 5h = (80*1 + 100*20)/21 ≈ 99%
  assert.equal(Math.round(claude5h.points[0]!.value), 48);
  assert.equal(Math.round(gemini5h.points[0]!.value), 99);
});

test('unified cyclePools includes all observed accounts uniformly while excluding missing quota entries', () => {
  const now = Date.now();
  const olderObserved = account('older-observed', 'Pro', [
    { id: 'gemini-10080', group: 'Gemini Models', label: 'Weekly', minutes: 10080, usedPercent: 54, resetAt: now + 2 * 86400_000, observedAt: now - 13 * 3600_000 },
    { id: 'gemini-300', group: 'Gemini Models', label: '5 hours', minutes: 300, usedPercent: 0, resetAt: now - 60_000, observedAt: now - 13 * 3600_000 },
  ], { provider: 'antigravity' });
  const missingQuota = account('missing-quota', 'Pro', [
    { id: 'gemini-300', group: 'Gemini Models', label: '5 hours', minutes: 300, usedPercent: null, resetAt: null, observedAt: null },
  ], { provider: 'antigravity' });

  const forecastPools = cyclePools([olderObserved, missingQuota], 'antigravity', now);
  const fiveHour = forecastPools.find(p => p.period === 300)!;
  const weekly = forecastPools.find(p => p.period === 10080)!;
  assert.equal(Math.round(fiveHour.points[0]!.value), 100);
  assert.equal(fiveHour.excluded, 1);
  assert.deepEqual(fiveHour.staleKeys, ['missing-quota', 'older-observed']);
  assert.deepEqual(fiveHour.memberKeys, ['older-observed', 'missing-quota']);
  assert.equal(Math.round(weekly.points[0]!.value), 46);
  assert.equal(weekly.staleIncluded, 1);
  assert.deepEqual(weekly.staleKeys, ['older-observed']);
  assert.equal(weekly.oldestObservedAt, now - 13 * 3600_000);
});
