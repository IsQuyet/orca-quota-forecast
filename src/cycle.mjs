import { isObservationFresh, selectWindows } from './quota.mjs';
import { credentialLabel } from './presentation.mjs';

const CAPACITY = {
  codex: new Map([['free', 1], ['go', 1], ['plus', 1], ['team', 1], ['edu', 1], ['enterprise', 1], ['pro 100', 5], ['pro 200', 20], ['pro 500', 50]]),
  claude: new Map([['free', 1], ['pro', 1], ['team', 1], ['enterprise', 1], ['max', 5], ['max 5x', 5], ['max 20x', 20]]),
  antigravity: new Map([['free', 1], ['plus', 1], ['pro', 1], ['google ai pro', 5], ['google ai ultra', 20], ['ultra', 20]]),
};

const FORECAST_FRESH_MS = 240_000;

function isForecastFresh(window, now, strict = true) {
  const observed = window?.observedAt;
  if (observed == null || !Number.isFinite(observed) || now < observed) return false;
  if (strict) return now - observed <= FORECAST_FRESH_MS;
  // In Forecast mode, include all valid windows except spent quotas whose reset passed before any post-reset observation.
  if (Number.isFinite(window?.resetAt) && window.resetAt <= now && observed <= window.resetAt && (window.usedPercent ?? 0) > 0) {
    return false;
  }
  return true;
}

function windowMinutes(window) {
  if (Number.isFinite(window?.minutes) && window.minutes > 0) return window.minutes;
  const id = String(window?.id ?? '').toLowerCase();
  if (id === 'five_hour' || id === '5h') return 300;
  if (id === 'seven_day' || id === '7d' || id.startsWith('seven_day_')) return 10080;
  if (id === 'monthly' || id === '30d') return 43200;
  return null;
}

export function subscriptionWeight(provider, plan) {
  if (typeof plan !== 'string' || !plan.trim()) return null;
  const multiplier = plan.match(/(?:^|\s)(\d+(?:\.\d+)?)\s*x(?:\s|$)/i);
  if (multiplier) {
    const value = Number(multiplier[1]);
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  const plans = Object.hasOwn(CAPACITY, provider) ? CAPACITY[provider] : undefined;
  return plans?.get(plan.trim().toLowerCase()) ?? null;
}

export function subscriptionLabel(account) {
  return account.rich?.plan?.trim() || account.plan?.trim() || 'Subscription not reported';
}

function nextCredentialAvailability(account, now) {
  if (account.disabled || account.requiresSignIn) return null;
  const deadlines = (account.cooldowns ?? [])
    .filter(item => item.scope !== 'model' && Number.isFinite(item.retryAt) && item.retryAt > now)
    .map(item => item.retryAt);
  return deadlines.length ? Math.max(...deadlines) : null;
}

function exhaustedWeeklyResetAt(account, now, strict = true) {
  const weekly = selectWindows(account).find(window =>
    window.model == null
    && (windowMinutes(window) === 10080 || window.id === 'seven_day' || window.id === '7d')
    && isForecastFresh(window, now, strict)
    && Number.isFinite(window.usedPercent)
    && window.usedPercent >= 100
    && Number.isFinite(window.resetAt)
    && window.resetAt > now,
  );
  return weekly ? weekly.resetAt : null;
}

export function cyclePools(accounts, provider, now = Date.now(), options = {}) {
  const strict = options?.strictFreshness !== false;
  const grouped = new Map();
  for (const account of accounts) {
    if (account.provider !== provider || account.disabled === true) continue;
    const plan = account.rich?.plan ?? account.plan;
    const weight = subscriptionWeight(provider, plan) ?? 1;
    const weeklyBlockedUntil = exhaustedWeeklyResetAt(account, now, strict);
    for (const rawWindow of selectWindows(account)) {
      const period = windowMinutes(rawWindow);
      if (period === null || rawWindow.model != null) continue;
      let window = rawWindow.minutes === period ? rawWindow : { ...rawWindow, minutes: period };
      let blockedByWeekly = null;
      if (period === 300 && weeklyBlockedUntil !== null) {
        if (Number.isFinite(rawWindow.resetAt) && rawWindow.resetAt > now) {
          if (rawWindow.resetAt <= weeklyBlockedUntil) {
            window = { ...window, usedPercent: 100, resetAt: weeklyBlockedUntil };
          } else if ((rawWindow.usedPercent ?? 0) >= 100) {
            window = { ...window, usedPercent: 100 };
          } else {
            blockedByWeekly = weeklyBlockedUntil;
          }
        } else {
          blockedByWeekly = weeklyBlockedUntil;
        }
      }
      const group = typeof rawWindow.group === 'string' && rawWindow.group.trim() ? rawWindow.group.trim() : null;
      const poolKey = `${group ?? ''}\0${period}`;
      const pool = grouped.get(poolKey) ?? { group, period, members: [] };
      pool.members.push({ account, window, weight, blockedByWeekly });
      grouped.set(poolKey, pool);
    }
  }
  return [...grouped.values()]
    .sort((a, b) => (b.group ?? '').localeCompare(a.group ?? '') || a.period - b.period)
    .map(pool => projectPool(pool, now, strict));
}

function projectPool(pool, now, strict = true) {
  const valid = pool.members.filter(({ window }) => Number.isFinite(window.usedPercent) && window.usedPercent >= 0 && window.usedPercent <= 100 && isForecastFresh(window, now, strict));
  const validSet = new Set(valid);
  const excludedMembers = pool.members.filter(member => !validSet.has(member));
  const staleMembers = valid.filter(({ window }) => now - window.observedAt > FORECAST_FRESH_MS);
  const staleKeys = [...new Set([...excludedMembers, ...staleMembers].map(member => member.account.key))];
  const memberKeys = [...new Set(pool.members.map(member => member.account.key))];
  const oldestObservedAt = staleMembers.length ? Math.min(...staleMembers.map(m => m.window.observedAt)) : null;
  const totalWeight = valid.reduce((sum, member) => sum + member.weight, 0);
  const horizon = now + pool.period * 60000;
  if (!valid.length || totalWeight <= 0) return { group: pool.group ?? null, period: pool.period, totalWeight, excluded: pool.members.length - valid.length, staleIncluded: 0, oldestObservedAt: null, staleKeys, memberKeys, points: [], events: [] };

  const ordered = [...valid].sort((a, b) => credentialLabel(a.account).localeCompare(credentialLabel(b.account)) || a.account.key.localeCompare(b.account.key));
  const state = new Map(ordered.map(member => {
    const canResume = !member.account.disabled && !member.account.requiresSignIn;
    const cooldownUntil = nextCredentialAvailability(member.account, now);
    const unavailableUntil = cooldownUntil !== null && member.blockedByWeekly !== null
      ? Math.max(cooldownUntil, member.blockedByWeekly)
      : cooldownUntil ?? member.blockedByWeekly;
    return [member, {
      remaining: 1 - member.window.usedPercent / 100,
      // Single-period exhaustion must not zero out other periods with remaining quota.
      active: canResume && unavailableUntil === null,
      unavailableUntil,
      resetAt: member.window.resetAt,
    }];
  }));
  const segments = () => ordered.map(member => {
    const item = state.get(member);
    const remaining = item.active ? item.remaining : 0;
    return {
      key: member.account.key,
      label: credentialLabel(member.account),
      plan: subscriptionLabel(member.account),
      weight: member.weight,
      remainingPercent: remaining * 100,
      rawRemainingPercent: Math.round(item.remaining * 100),
      resetAt: item.resetAt,
      active: item.active,
      contribution: remaining * member.weight / totalWeight * 100,
    };
  });
  const value = () => kahanSum(segments().map(segment => segment.contribution).sort((a, b) => a - b));
  const point = at => ({ at, value: value(), segments: segments() });
  const points = [point(now)];
  const events = [];
  const scheduled = [];
  for (const member of ordered) {
    const item = state.get(member);
    if (Number.isFinite(item.resetAt) && item.resetAt > now && item.resetAt <= horizon) scheduled.push({ at: item.resetAt, kind: 'reset', member });
    if (item.unavailableUntil !== null && item.unavailableUntil > now && item.unavailableUntil <= horizon) scheduled.push({ at: item.unavailableUntil, kind: 'cooldown', member });
  }
  scheduled.sort((a, b) => a.at - b.at || (a.kind === 'reset' ? -1 : 1));
  for (let index = 0; index < scheduled.length;) {
    const at = scheduled[index].at;
    const group = [];
    while (index < scheduled.length && scheduled[index].at === at) group.push(scheduled[index++]);
    for (const event of group) {
      const item = state.get(event.member);
      const before = item.active ? item.remaining : 0;
      const canResume = !event.member.account.disabled && !event.member.account.requiresSignIn;
      if (event.kind === 'reset') {
        item.remaining = 1;
        if (canResume && (item.unavailableUntil === null || item.unavailableUntil <= at)) item.active = true;
      } else {
        if (canResume) item.active = true;
        item.unavailableUntil = null;
      }
      const after = item.active ? item.remaining : 0;
      const change = (after - before) * event.member.weight / totalWeight * 100;
      if (Math.abs(change) > 0.0001) events.push({ at, kind: event.kind, key: event.member.account.key, plan: subscriptionLabel(event.member.account), account: credentialLabel(event.member.account), weight: event.member.weight, change, period: pool.period, group: pool.group ?? null });
    }
    points.push(point(at));
  }
  if (points.at(-1).at < horizon) points.push(point(horizon));
  return { group: pool.group ?? null, period: pool.period, totalWeight, excluded: pool.members.length - valid.length, staleIncluded: staleMembers.length, oldestObservedAt, staleKeys, memberKeys, points, events };
}

function kahanSum(values) {
  let total = 0;
  let comp = 0;
  for (const value of values) {
    const next = total + value;
    comp += Math.abs(total) >= Math.abs(value) ? (total - next) + value : (value - next) + total;
    total = next;
  }
  return total + comp;
}

export function periodLabel(minutes) {
  if (minutes === 300) return '5-hour';
  if (minutes === 10080) return 'Weekly';
  if (minutes === 43200) return 'Monthly';
  if (minutes % 1440 === 0) return `${minutes / 1440}-day`;
  if (minutes % 60 === 0) return `${minutes / 60}-hour`;
  return `${minutes}-minute`;
}
