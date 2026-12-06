import { isObservationFresh, selectWindows } from './quota.mjs';
import { credentialLabel } from './presentation.mjs';

const CAPACITY = {
  codex: new Map([['plus', 1], ['pro 100', 5], ['pro 200', 20]]),
  claude: new Map([['pro', 1], ['max', 5], ['max 5x', 5], ['max 20x', 20]]),
};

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
  if (account.disabled || account.requiresSignIn || account.unavailable) return null;
  const deadlines = (account.cooldowns ?? [])
    .filter(item => item.scope !== 'model' && Number.isFinite(item.retryAt) && item.retryAt > now)
    .map(item => item.retryAt);
  return deadlines.length ? Math.max(...deadlines) : null;
}

function exhaustedWeeklyResetAt(account, now) {
  const weekly = selectWindows(account).find(window =>
    window.model == null
    && (window.minutes === 10080 || window.id === 'seven_day' || window.id === '7d')
    && isObservationFresh(window, now)
    && Number.isFinite(window.usedPercent)
    && window.usedPercent >= 100
    && Number.isFinite(window.resetAt)
    && window.resetAt > now,
  );
  return weekly ? weekly.resetAt : null;
}

export function cyclePools(accounts, provider, now = Date.now()) {
  const grouped = new Map();
  for (const account of accounts) {
    if (account.provider !== provider || account.disabled === true) continue;
    const plan = account.rich?.plan ?? account.plan;
    const weight = subscriptionWeight(provider, plan);
    if (weight == null) continue;
    const weeklyBlockedUntil = exhaustedWeeklyResetAt(account, now);
    for (const rawWindow of selectWindows(account)) {
      if (!Number.isFinite(rawWindow.minutes) || rawWindow.minutes <= 0 || rawWindow.model != null) continue;
      let window = rawWindow;
      let blockedByWeekly = null;
      if (rawWindow.minutes === 300 && weeklyBlockedUntil !== null && Number.isFinite(rawWindow.resetAt) && rawWindow.resetAt > now) {
        if (rawWindow.resetAt <= weeklyBlockedUntil) {
          window = { ...rawWindow, usedPercent: 100, resetAt: weeklyBlockedUntil };
        } else if ((rawWindow.usedPercent ?? 0) >= 100) {
          window = { ...rawWindow, usedPercent: 100 };
        } else {
          blockedByWeekly = weeklyBlockedUntil;
        }
      }
      const period = window.minutes;
      const pool = grouped.get(period) ?? { period, members: [] };
      pool.members.push({ account, window, weight, blockedByWeekly });
      grouped.set(period, pool);
    }
  }
  return [...grouped.values()].sort((a, b) => a.period - b.period).map(pool => projectPool(pool, now));
}

function projectPool(pool, now) {
  const valid = pool.members.filter(({ window }) => Number.isFinite(window.usedPercent) && window.usedPercent >= 0 && window.usedPercent <= 100 && isObservationFresh(window, now));
  const totalWeight = valid.reduce((sum, member) => sum + member.weight, 0);
  const horizon = valid.reduce((latest, { window }) => Number.isFinite(window.resetAt) && window.resetAt > now ? Math.max(latest, window.resetAt) : latest, now);
  if (!valid.length || totalWeight <= 0 || horizon <= now) return { period: pool.period, totalWeight, excluded: pool.members.length - valid.length, points: [], events: [] };

  const ordered = [...valid].sort((a, b) => credentialLabel(a.account).localeCompare(credentialLabel(b.account)) || a.account.key.localeCompare(b.account.key));
  const state = new Map(ordered.map(member => {
    const cooldownUntil = nextCredentialAvailability(member.account, now);
    const unavailableUntil = cooldownUntil !== null && member.blockedByWeekly !== null
      ? Math.max(cooldownUntil, member.blockedByWeekly)
      : cooldownUntil ?? member.blockedByWeekly;
    return [member, {
      remaining: 1 - member.window.usedPercent / 100,
      active: member.account.available === true && member.blockedByWeekly === null,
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
      contribution: remaining * member.weight / totalWeight * 100,
    };
  });
  const value = () => segments().reduce((sum, segment) => sum + segment.contribution, 0);
  const point = at => ({ at, value: value(), segments: segments() });
  const points = [point(now)];
  const events = [];
  const scheduled = [];
  for (const member of ordered) {
    const item = state.get(member);
    if (Number.isFinite(item.resetAt) && item.resetAt > now && item.resetAt <= horizon) scheduled.push({ at: item.resetAt, kind: 'reset', member });
    if (item.unavailableUntil !== null && item.unavailableUntil <= horizon && Number.isFinite(item.resetAt) && item.resetAt > item.unavailableUntil) scheduled.push({ at: item.unavailableUntil, kind: 'cooldown', member });
  }
  scheduled.sort((a, b) => a.at - b.at || (a.kind === 'reset' ? -1 : 1));
  for (let index = 0; index < scheduled.length;) {
    const at = scheduled[index].at;
    const group = [];
    while (index < scheduled.length && scheduled[index].at === at) group.push(scheduled[index++]);
    for (const event of group) {
      const item = state.get(event.member);
      const before = item.active ? item.remaining : 0;
      const canResume = !event.member.account.disabled && !event.member.account.requiresSignIn && !event.member.account.unavailable
        && (event.member.account.available === true || event.member.account.quotaBlocked === true || item.unavailableUntil !== null);
      if (event.kind === 'reset') {
        item.remaining = 1;
        if (canResume && (item.unavailableUntil === null || item.unavailableUntil <= at)) item.active = true;
      } else {
        if (canResume && item.resetAt !== null && item.resetAt > at) item.active = true;
        item.unavailableUntil = null;
      }
      const after = item.active ? item.remaining : 0;
      const change = (after - before) * event.member.weight / totalWeight * 100;
      if (Math.abs(change) > 0.0001) events.push({ at, kind: event.kind, key: event.member.account.key, plan: subscriptionLabel(event.member.account), account: credentialLabel(event.member.account), weight: event.member.weight, change, period: pool.period });
    }
    points.push(point(at));
  }
  return { period: pool.period, totalWeight, excluded: pool.members.length - valid.length, points, events };
}

export function periodLabel(minutes) {
  if (minutes === 300) return '5-hour';
  if (minutes === 10080) return 'Weekly';
  if (minutes === 43200) return 'Monthly';
  if (minutes % 1440 === 0) return `${minutes / 1440}-day`;
  if (minutes % 60 === 0) return `${minutes / 60}-hour`;
  return `${minutes}-minute`;
}
