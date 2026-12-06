import type { Account, Preferences, Snapshot, Window } from './types.ts';
import { cyclePools, periodLabel, type CyclePool } from './cycle.mjs';
import { OBSERVATION_FRESH_MS, isObservationFresh, selectDisplayWindow, selectWindows } from './quota.mjs';
import { clip, displayAccount, observationAge } from './presentation.mjs';

function status(text: string, tooltip: string, tone: 'warning' | 'neutral') {
  // Orca's status schema measures these limits in UTF-16 units.
  return { text: clip(text, 64), tooltip: clip(tooltip, 256), tone };
}

export function duration(at: number | null | undefined, now = Date.now()): string {
  if (at == null) return 'reset unknown';
  const minutes = Math.ceil((at - now) / 60000);
  if (minutes <= 0) return 'reset passed';
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.ceil(minutes / 60)}h`;
  return `${Math.ceil(minutes / 1440)}d`;
}

function compactPeriod(minutes: number): string {
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes / 1440)}d`;
}

function compactCountdown(at: number | null | undefined, now = Date.now()): string | null {
  if (at == null || !Number.isFinite(at) || !Number.isFinite(new Date(at).getTime())) return null;
  if (at <= now) return 'reset passed';
  const minutes = Math.ceil((at - now) / 60000);
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) {
    const hours = Math.floor(minutes / 60);
    const remainder = minutes % 60;
    return `${hours}h${remainder ? `${remainder}m` : ''}`;
  }
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  return `${days}d${hours ? `${hours}h` : ''}`;
}

function poolNextAt(pool: CyclePool, now: number): number | null {
  const upcoming = pool.events.find(event => event.at > now);
  if (upcoming) return upcoming.at;
  const segments = pool.points[0]?.segments ?? [];
  const activeResets = segments
    .filter(segment => segment.active && Number.isFinite(segment.resetAt))
    .map(segment => segment.resetAt as number);
  if (activeResets.length) return Math.min(...activeResets);
  const anyResets = segments
    .filter(segment => Number.isFinite(segment.resetAt))
    .map(segment => segment.resetAt as number);
  return anyResets.length ? Math.min(...anyResets) : null;
}

function formatPoolTooltip(pool: CyclePool, now: number): string {
  const remaining = Math.round(pool.points[0]?.value ?? 0);
  const label = pool.group ? `${pool.group} ${compactPeriod(pool.period)}` : periodLabel(pool.period);
  const nextEvent = pool.events.find(event => event.at > now);
  const segments = pool.points[0]?.segments ?? [];
  if (nextEvent) {
    const countdown = compactCountdown(nextEvent.at, now);
    const totalChange = pool.events
      .filter(event => event.at === nextEvent.at)
      .reduce((sum, event) => sum + event.change, 0);
    if (segments.length > 1 && totalChange >= 1) {
      return `${label}: ${remaining}% left (+${Math.round(totalChange)}% in ${countdown})`;
    }
    return `${label}: ${remaining}% left · resets in ${countdown}`;
  }
  const nextAt = poolNextAt(pool, now);
  const countdown = compactCountdown(nextAt, now);
  if (!countdown) return `${label}: ${remaining}% left`;
  return countdown === 'reset passed'
    ? `${label}: ${remaining}% left · reset passed`
    : `${label}: ${remaining}% left · resets in ${countdown}`;
}

export function displayWindows(account: Account): Window[] {
  return selectWindows(account);
}

export function isFresh(snapshot: Snapshot | null, now = Date.now()): boolean {
  return !!snapshot && snapshot.observedAt !== null && now - snapshot.observedAt <= OBSERVATION_FRESH_MS && now >= snapshot.observedAt && !snapshot.error && !snapshot.rejected;
}

export function summary(provider: string, snapshot: Snapshot | null, _preferences: Preferences, _host: string, now = Date.now()) {
  const title = provider === 'codex' ? 'Codex' : provider === 'claude' ? 'Claude' : 'Antigravity';
  if (snapshot && snapshot.observedAt === null && !snapshot.error && !snapshot.rejected && snapshot.readState !== 'settled') {
    return status(`${title} · Checking…`, 'Checking accounts…', 'neutral');
  }
  const accounts = (snapshot?.accounts ?? []).filter(a => a.provider === provider);
  const fresh = isFresh(snapshot, now);
  const available = accounts.filter(a => a.available).length;
  const pools = cyclePools(accounts, provider, now).filter(pool => pool.points.length > 0);
  const primary = [...pools].sort((a, b) => a.period - b.period || (a.points[0]?.value ?? 0) - (b.points[0]?.value ?? 0))[0] ?? null;
  const chosen = displayAccount(accounts, now);
  const fallbackWindow = chosen ? selectDisplayWindow(chosen) : null;

  let text: string;
  if (!fresh) {
    const warning = snapshot?.rejected ? 'Authentication failed' : snapshot?.error ? 'Unavailable' : snapshot ? 'Stale' : 'N/A';
    text = snapshot ? `${title} —/— · ${warning}` : `${title} 0/0 · N/A`;
  } else if (primary) {
    const remaining = Math.round(primary.points[0]!.value);
    const periodTag = compactPeriod(primary.period);
    const countdown = compactCountdown(poolNextAt(primary, now), now);
    text = `${title} · ${remaining}% ${periodTag}${countdown ? ` · ${countdown}` : ''}`;
  } else if (chosen && fallbackWindow?.usedPercent != null) {
    const remaining = Math.max(0, Math.min(100, Math.round(100 - fallbackWindow.usedPercent)));
    const periodTag = fallbackWindow.minutes != null && fallbackWindow.minutes > 0 ? ` ${compactPeriod(fallbackWindow.minutes)}` : '';
    const countdown = compactCountdown(fallbackWindow.resetAt, now);
    text = `${title} · ${remaining}%${periodTag}${countdown ? ` · ${countdown}` : ''}`;
  } else {
    text = `${title} ${available}/${accounts.length} · N/A`;
  }

  const tooltipParts: string[] = [];
  if (!fresh) {
    tooltipParts.push(snapshot ? `${title} —/—` : `${title} 0/0`);
    if (snapshot?.rejected) tooltipParts.push('Could not authenticate. Check the host connection settings.');
    else if (snapshot?.error) tooltipParts.push('Could not update usage. Check this host in the panel.');
    else if (snapshot) tooltipParts.push('Account availability is out of date.');
    else tooltipParts.push('N/A');
  } else {
    tooltipParts.push(accounts.length ? `${title} ${available}/${accounts.length} available` : `${title} 0/0`);
  }

  if (pools.length) {
    for (const pool of pools) tooltipParts.push(formatPoolTooltip(pool, now));
    const oldestAges = pools.map(p => p.oldestObservedAt).filter((at): at is number => at !== null);
    if (oldestAges.length) {
      tooltipParts.push(observationAge(Math.min(...oldestAges), now) ?? 'Update time unknown');
    }
  } else if (chosen && fallbackWindow?.usedPercent != null) {
    const remaining = Math.max(0, Math.min(100, Math.round(100 - fallbackWindow.usedPercent)));
    const countdown = compactCountdown(fallbackWindow.resetAt, now);
    tooltipParts.push(`${remaining}% left`);
    if (countdown) tooltipParts.push(countdown === 'reset passed' ? countdown : `resets in ${countdown}`);
    if (!isObservationFresh(fallbackWindow, now)) {
      tooltipParts.push(observationAge(fallbackWindow.observedAt, now) ?? 'Update time unknown');
    }
  } else if (snapshot) {
    tooltipParts.push('N/A');
  }

  return status(text, tooltipParts.join(' · '), fresh ? 'neutral' : 'warning');
}
