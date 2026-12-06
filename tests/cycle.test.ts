import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cyclePools, periodLabel, subscriptionWeight } from '../src/cycle.mjs';
import type { Account, Window } from '../src/types.ts';

const window = (minutes: number, usedPercent: number, resetAt: number): Window => ({ label: `${minutes} minutes`, minutes, usedPercent, resetAt, observedAt: Date.now() });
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
    account('pro', 'Pro', [window(300, 40, now + 60 * 60_000), window(10080, 50, now + 6 * 86400_000)]),
    account('max', 'Max 20x', [window(300, 50, now + 2 * 60 * 60_000), window(10080, 80, now + 7 * 86400_000)]),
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

test('stale quota observations do not produce a future capacity forecast', () => {
  const now = Date.now();
  const stale = account('stale', 'Max 20x', [window(10080, 20, now + 3 * 86400_000)]);
  stale.windows[0]!.observedAt = now - 300_000;
  const [pool] = cyclePools([stale], 'claude', now);
  assert.equal(pool!.points.length, 0);
  assert.equal(pool!.excluded, 1);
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
    window(300, 30, now + 2 * 60 * 60_000),
    window(10080, 100, now + 4 * 60 * 60_000),
  ], { available: false, quotaBlocked: true });
  const healthy = account('healthy', 'Max 5x', [
    window(300, 20, now + 3 * 60 * 60_000),
    window(10080, 50, now + 5 * 86400_000),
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

test('mixed 5h-exhausted and weekly-exhausted accounts recover accurately across both Forecast charts', () => {
  const now = Date.now();
  // Account A: 5h exhausted (resets in 2h), Weekly still 100% left (resetAt null when unused).
  const fiveHourSpent = account('a-5h-spent', 'Team', [
    window(300, 100, now + 2 * 3600_000),
    { label: 'Weekly', minutes: 10080, usedPercent: 0, resetAt: null, observedAt: now },
  ], { provider: 'codex', available: false, quotaBlocked: true });
  // Account B: 5h has 100% left (resetAt null when unused), Weekly exhausted (resets in 3d).
  const weeklySpent = account('b-7d-spent', 'Team', [
    { label: '5 hours', minutes: 300, usedPercent: 0, resetAt: null, observedAt: now },
    window(10080, 100, now + 3 * 86400_000),
  ], { provider: 'codex', available: false, quotaBlocked: true });

  const pools = cyclePools([fiveHourSpent, weeklySpent], 'codex', now);
  const fiveHour = pools.find(p => p.period === 300)!;
  const weekly = pools.find(p => p.period === 10080)!;

  // 5-hour: 0% now -> jumps to 50% at +2h when Account A's 5h resets (Account B stays blocked by exhausted Weekly).
  assert.equal(Math.round(fiveHour.points[0]!.value), 0);
  assert.equal(fiveHour.events.length, 1);
  assert.equal(fiveHour.events[0]!.at, now + 2 * 3600_000);
  assert.equal(Math.round(fiveHour.points.at(-1)!.value), 50);

  // Weekly: 0% now while Account A waits for its 2h 5h-cooldown, then +50% at +2h, then 100% at +3d when Account B resets.
  assert.equal(Math.round(weekly.points[0]!.value), 0);
  assert.equal(weekly.events.length, 2);
  assert.equal(weekly.events[0]!.at, now + 2 * 3600_000);
  assert.equal(Math.round(weekly.points[1]!.value), 50);
  assert.equal(weekly.events[1]!.at, now + 3 * 86400_000);
  assert.equal(Math.round(weekly.points.at(-1)!.value), 100);
});
