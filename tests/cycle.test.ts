import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cyclePools, periodLabel, subscriptionWeight } from '../src/cycle.mjs';
import type { Account } from '../src/types.ts';

const window = (minutes: number, usedPercent: number, resetAt: number) => ({ label: `${minutes} minutes`, minutes, usedPercent, resetAt, observedAt: Date.now() });
const account = (key: string, plan: string, windows: ReturnType<typeof window>[], overrides: Partial<Account> = {}): Account => ({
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

test('the latest parseable recent request identifies one credential for highlighting', () => {
  const now = Date.now();
  const older = account('older', 'Pro', [window(10080, 20, now + 3 * 86400_000)]);
  const latest = account('latest', 'Max 20x', [window(10080, 50, now + 4 * 86400_000)]);
  older.recent = [{ label: new Date(now - 60 * 60_000).toISOString(), success: 1, failed: 0 }];
  latest.recent = [{ label: new Date(now - 5 * 60_000).toISOString(), success: 1, failed: 0 }];
  const [pool] = cyclePools([older, latest], 'claude', now);
  assert.equal(pool!.recentKey, 'latest');
  assert.equal(pool!.points[0]!.segments.find(segment => segment.key === 'latest')!.lastUsedAt, now - 5 * 60_000);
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
