import { createHash } from 'node:crypto';
import { DirectFailure } from './errors.ts';
import { bool, finite, object, text, timestamp } from './values.ts';
import type { Account, Window } from '../types.ts';
import type { JsonObject } from './values.ts';

export interface CredentialList { files: JsonObject[]; observedAt: number }

function observedQuota(entry: JsonObject, provider: string): Window[] {
  const quota = object(entry.quota) ? entry.quota : {};
  const observedAt = timestamp(quota.observed_at ?? quota.observedAt);
  const signals = object(quota.signals) ? quota.signals : {};
  if (!observedAt) return [];
  const lower = new Map(Object.entries(signals).map(([key, value]) => [key.toLowerCase(), value]));
  const result: Window[] = [];
  if (provider === 'claude') {
    for (const [id, label, minutes] of [['5h', '5 hours', 300], ['7d', '7 days', 10080]] as const) {
      const prefix = `anthropic-ratelimit-unified-${id}-`;
      const utilization = finite(lower.get(`${prefix}utilization`));
      const reset = timestamp(lower.get(`${prefix}reset`));
      if (utilization !== null || reset !== null) result.push({ id, label, usedPercent: utilization === null ? null : Math.max(0, Math.min(100, utilization * 100)), resetAt: reset, observedAt, minutes });
    }
  } else if (provider === 'codex') {
    for (const [name, label] of [['primary', 'Primary'], ['secondary', 'Secondary']] as const) {
      const prefix = `x-codex-${name}-`;
      const minutes = finite(lower.get(`${prefix}window-minutes`));
      if (minutes === null || minutes <= 0) continue;
      const used = finite(lower.get(`${prefix}used-percent`));
      const absolute = timestamp(lower.get(`${prefix}reset-at`));
      const after = finite(lower.get(`${prefix}reset-after-seconds`));
      result.push({ id: name, label, usedPercent: used === null ? null : Math.max(0, Math.min(100, used)), resetAt: absolute ?? (after === null ? null : observedAt + after * 1000), observedAt, minutes });
    }
  }
  return result;
}

function observedModelWindows(entry: JsonObject, provider: string): Window[] {
  if (!object(entry.model_quotas)) return [];
  return Object.entries(entry.model_quotas).slice(0, 100).flatMap(([model, quota]) => {
    if (!object(quota)) return [];
    return observedQuota({ quota }, provider).map(window => ({ ...window, model }));
  });
}

function planLabel(provider: string, entry: JsonObject): string | null {
  const quota = object(entry.quota) ? entry.quota : {};
  const signals = object(quota.signals) ? quota.signals : {};
  const lower = new Map(Object.entries(signals).map(([key, value]) => [key.toLowerCase(), value]));
  const idToken = object(entry.id_token) ? entry.id_token : {};
  const plan = text(provider === 'codex' ? lower.get('x-codex-plan-type') ?? idToken.plan_type ?? idToken.chatgpt_plan_type : entry.rate_limit_tier ?? entry.organization_type);
  if (!plan) return null;
  if (provider === 'codex') return ({ pro: 'Pro 200', prolite: 'Pro 100', promax: 'Pro 500', plus: 'Plus', team: 'Team', free: 'Free' } as Record<string, string>)[plan.toLowerCase()] ?? plan;
  if (String(entry.organization_type).toLowerCase() === 'claude_team') return 'Team';
  const lowerPlan = plan.toLowerCase();
  if (lowerPlan.endsWith('claude_max_20x')) return 'Max 20x';
  if (lowerPlan.endsWith('claude_max_5x')) return 'Max 5x';
  if (lowerPlan.endsWith('claude_max')) return 'Max';
  if (lowerPlan.endsWith('claude_pro')) return 'Pro';
  return plan;
}

export function normalizeAccount(entry: JsonObject, observedAt: number): Account | null {
  const provider = text(entry.provider, 80)?.toLowerCase() ?? 'unknown';
  const name = text(entry.name ?? entry.id, 1024);
  const authIndex = text(entry.auth_index ?? entry.authIndex, 256);
  if (!name || !authIndex) return null;
  const disabled = bool(entry.disabled);
  const requiresSignIn = entry.requires_sign_in === true || entry.requiresSignIn === true;
  const unavailable = entry.unavailable === true;
  const quotaBlocked = entry.quota_blocked === true || entry.quotaBlocked === true;
  const rawStatus = text(entry.status, 80) ?? 'unknown';
  const cooldowns = Array.isArray(entry.cooldowns) ? entry.cooldowns.slice(0, 100).flatMap(value => {
    if (!object(value)) return [];
    return [{ scope: text(value.scope, 80) ?? 'unknown', model: text(value.model_key ?? value.model, 256), reason: text(value.reason, 256), retryAt: timestamp(value.retry_at ?? value.retryAt), httpStatus: finite(value.http_status ?? value.httpStatus) }];
  }) : [];
  const blocked = cooldowns.some(item => item.scope !== 'model');
  const available = (rawStatus === 'ready' || rawStatus === 'active') && disabled === false && !requiresSignIn && !unavailable && !quotaBlocked && !blocked;
  const identity = { name, authIndex };
  const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  const quotaValue = entry.quota;
  const signals = object(quotaValue) && object(quotaValue.signals) ? quotaValue.signals : {};
  const lower = new Map(Object.entries(signals).map(([item, value]) => [item.toLowerCase(), value]));
  const balance = finite(lower.get('x-codex-credits-balance'));
  const recent = Array.isArray(entry.recent_requests) ? entry.recent_requests.slice(0, 100).flatMap(item => object(item) ? [{
    label: text(item.time, 80), success: finite(item.success), failed: finite(item.failed),
  }] : []) : [];
  return {
    key, identity, provider, email: text(entry.email, 256) ?? name, name, status: rawStatus, disabled, available,
    requiresSignIn, quotaBlocked, unavailable, priority: finite(entry.priority), windows: observedQuota(entry, provider), modelWindows: observedModelWindows(entry, provider),
    plan: planLabel(provider, entry), credits: provider === 'codex' ? { balance, unlimited: String(lower.get('x-codex-credits-unlimited')).toLowerCase() === 'true' } : null,
    cooldowns, recent,
  };
}

export function parseCredentialList(value: unknown): CredentialList {
  if (!object(value) || !Array.isArray(value.files) || value.files.length > 500 || value.files.some(item => !object(item))) throw new DirectFailure('schema');
  return { files: value.files as JsonObject[], observedAt: timestamp(value.observed_at ?? value.observedAt) ?? Date.now() };
}

export function findCredential(files: JsonObject[], account: Account): JsonObject {
  const matches = files.filter(entry => text(entry.name ?? entry.id) === account.identity.name && text(entry.auth_index ?? entry.authIndex) === account.identity.authIndex);
  if (matches.length !== 1) throw new DirectFailure('schema');
  return matches[0]!;
}
