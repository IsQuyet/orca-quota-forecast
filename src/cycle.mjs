import { isObservationFresh, selectWindows } from './quota.mjs';
import { credentialLabel } from './presentation.mjs';

const CAPACITY = {
  codex: new Map([['free', 1], ['go', 1], ['plus', 1], ['team', 1], ['edu', 1], ['enterprise', 1], ['pro 100', 5], ['pro 200', 20], ['pro 500', 50]]),
  claude: new Map([['free', 1], ['pro', 1], ['team', 1], ['enterprise', 1], ['max', 5], ['max 5x', 5], ['max 20x', 20]]),
};

const FORECAST_FRESH_MS = 240_000;

function isForecastFresh(window, now) {
  const observed = window?.observedAt;
  return observed != null && now - observed <= FORECAST_FRESH_MS && now >= observed;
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
  if (account.disabled || account.requiresSignIn || account.unavailable) return null;
  const deadlines = (account.cooldowns ?? [])
    .filter(item => item.scope !== 'model' && Number.isFinite(item.retryAt) && item.retryAt > now)
    .map(item => item.retryAt);
  return deadlines.length ? Math.max(...deadlines) : null;
}

function exhaustedWeeklyResetAt(account, now) {
  const weekly = selectWindows(account).find(window =>
    window.model == null
    && (windowMinutes(window) === 10080 || window.id === 'seven_day' || window.id === '7d')
    && isForecastFresh(window, now)
    && Number.isFinite(window.usedPercent)
    && window.usedPercent >= 100
    && Number.isFinite(window.resetAt)
    && window.resetAt > now,
  );
  return weekly ? weekly.resetAt : null;
}

function exhaustedOtherResetAt(account, excludePeriod, now) {
  const resets = selectWindows(account)
    .filter(window =>
      window.model == null
      && windowMinutes(window) !== excludePeriod
      && isForecastFresh(window, now)
      && Number.isFinite(window.usedPercent)
      && window.usedPercent >= 100
      && Number.isFinite(window.resetAt)
      && window.resetAt > now,
    )
    .map(window => window.resetAt);
  return resets.length ? Math.max(...resets) : null;
}

export function cyclePools(accounts, provider, now = Date.now()) {
  const grouped = new Map();
  for (const account of accounts) {
    if (account.provider !== provider || account.disabled === true) continue;
    const plan = account.rich?.plan ?? account.plan;
    const weight = subscriptionWeight(provider, plan) ?? 1;
    const weeklyBlockedUntil = exhaustedWeeklyResetAt(account, now);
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
      const blockedByOther = period !== 300 ? exhaustedOtherResetAt(account, period, now) : null;
      const pool = grouped.get(period) ?? { period, members: [] };
      pool.members.push({ account, window, weight, blockedByWeekly, blockedByOther });
      grouped.set(period, pool);
    }
  }
  return [...grouped.values()].sort((a, b) => a.period - b.period).map(pool => projectPool(pool, now));
}

function projectPool(pool, now) {
  const valid = pool.members.filter(({ window }) => Number.isFinite(window.usedPercent) && window.usedPercent >= 0 && window.usedPercent <= 100 && isForecastFresh(window, now));
  const totalWeight = valid.reduce((sum, member) => sum + member.weight, 0);
  const horizon = now + pool.period * 60000;
  if (!valid.length || totalWeight <= 0) return { period: pool.period, totalWeight, excluded: pool.members.length - valid.length, points: [], events: [] };

  const ordered = [...valid].sort((a, b) => credentialLabel(a.account).localeCompare(credentialLabel(b.account)) || a.account.key.localeCompare(b.account.key));
  const state = new Map(ordered.map(member => {
    const cooldownUntil = nextCredentialAvailability(member.account, now);
    const inferredWait = member.blockedByWeekly ?? (member.account.available === false ? member.blockedByOther : null);
    const unavailableUntil = cooldownUntil !== null && inferredWait !== null
      ? Math.max(cooldownUntil, inferredWait)
      : cooldownUntil ?? inferredWait;
    const healthyCredential = !member.account.disabled && !member.account.requiresSignIn && !member.account.unavailable;
    const windowBlockedOnlyByMissingSignal = member.account.available === false && unavailableUntil === null && member.window.usedPercent < 100;
    const active = member.blockedByWeekly === null && unavailableUntil === null
      && (member.account.available === true || (healthyCredential && (windowBlockedOnlyByMissingSignal || member.window.usedPercent >= 100)));
    return [member, {
      remaining: 1 - member.window.usedPercent / 100,
      active,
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
  const value = () => segments().reduce((sum, segment) => sum + segment.contribution, 0);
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
      const canResume = !event.member.account.disabled && !event.member.account.requiresSignIn && !event.member.account.unavailable;
      if (event.kind === 'reset') {
        item.remaining = 1;
        if (canResume && (item.unavailableUntil === null || item.unavailableUntil <= at)) item.active = true;
      } else {
        item.unavailableUntil = null;
        if (canResume) item.active = true;
      }
      const after = item.active ? item.remaining : 0;
      const change = (after - before) * event.member.weight / totalWeight * 100;
      if (Math.abs(change) > 0.0001) events.push({ at, kind: event.kind, key: event.member.account.key, plan: subscriptionLabel(event.member.account), account: credentialLabel(event.member.account), weight: event.member.weight, change, period: pool.period });
    }
    points.push(point(at));
  }
  if (points.at(-1).at < horizon) points.push(point(horizon));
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
