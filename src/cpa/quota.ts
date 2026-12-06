import { createHash } from 'node:crypto';
import { apiCall, requestJson, type ApiFetch } from './api.ts';
import { DirectFailure, directErrorMessage } from './errors.ts';
import { finite, object, text, timestamp } from './values.ts';
import type { Account, Credits, Rich, Window } from '../types.ts';
import type { JsonObject } from './values.ts';

const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const CODEX_RESET_CREDITS_URL = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits';
const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const ANTIGRAVITY_SUMMARY_URL = 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary';

function antigravityGroupLabel(raw: unknown): string | null {
  const name = text(raw, 80);
  if (!name) return null;
  if (/claude.*gpt|gpt.*claude/i.test(name)) return 'Claude & GPT';
  if (/gemini/i.test(name)) return 'Gemini Models';
  return name;
}

function antigravityWindowMinutes(rawWindow: unknown): number | null {
  const w = text(rawWindow, 40)?.toLowerCase();
  if (w === '5h') return 300;
  if (w === 'weekly') return 10080;
  if (w === 'monthly') return 43200;
  return null;
}

function providerWindows(provider: string, body: JsonObject, observedAt: number): Window[] {
  const result: Window[] = [];
  const add = (id: string, label: string, used: unknown, reset: unknown, minutes: unknown, group?: string | null) => {
    const percent = finite(used);
    const windowMinutes = finite(minutes);
    result.push({ id, ...(group ? { group } : {}), label, usedPercent: percent === null ? null : Math.max(0, Math.min(100, percent)), resetAt: timestamp(reset), observedAt, ...(windowMinutes && windowMinutes > 0 ? { minutes: windowMinutes } : {}) });
  };
  if (provider === 'codex') {
    const rateLimit = object(body.rate_limit) ? body.rate_limit : {};
    for (const [key, label] of [['primary_window', 'Primary'], ['secondary_window', 'Secondary']] as const) {
      const window = rateLimit[key];
      if (object(window)) add(key, label, window.used_percent, window.reset_at, typeof window.limit_window_seconds === 'number' ? window.limit_window_seconds / 60 : null);
    }
  } else if (provider === 'claude') {
    const window = (key: string, label: string, minutes: number) => {
      const value = body[key];
      if (object(value)) add(key, label, value.utilization, value.resets_at, minutes);
    };
    window('five_hour', '5 hours', 300);
    window('seven_day', '7 days', 10080);
    if (Array.isArray(body.limits)) for (const [index, value] of body.limits.slice(0, 50).entries()) {
      if (object(value)) {
        const scope = object(value.scope) && object(value.scope.model) ? text(value.scope.model.display_name, 100) : null;
        add(`${text(value.kind, 40) ?? 'limit'}-${index}`, scope ? `${text(value.kind, 40) ?? 'Limit'} · ${scope}` : text(value.kind, 40) ?? 'Limit', value.percent, value.resets_at, null);
      }
    }
  } else if (provider === 'antigravity') {
    const collectBucket = (bucket: JsonObject, group: string | null, index: number) => {
      const remaining = finite(bucket.remainingFraction);
      if (remaining === null) return;
      const used = (1 - Math.max(0, Math.min(1, remaining))) * 100;
      const mins = antigravityWindowMinutes(bucket.window);
      const label = text(bucket.displayName, 80) ?? (mins === 300 ? '5 hours' : mins === 10080 ? 'Weekly' : text(bucket.bucketId, 40) ?? 'Quota');
      const slug = group ? group.toLowerCase().replace(/[^a-z0-9]+/g, '_') : 'bucket';
      add(`${slug}-${mins ?? index}`, label, used, bucket.resetTime, mins, group);
    };
    if (Array.isArray(body.groups)) {
      for (const groupEntry of body.groups.slice(0, 20)) {
        if (!object(groupEntry)) continue;
        const groupName = antigravityGroupLabel(groupEntry.displayName);
        if (Array.isArray(groupEntry.buckets)) {
          for (const [idx, bucket] of groupEntry.buckets.slice(0, 20).entries()) {
            if (object(bucket)) collectBucket(bucket, groupName, idx);
          }
        }
      }
    }
    if (!result.length && Array.isArray(body.buckets)) {
      for (const [idx, bucket] of body.buckets.slice(0, 20).entries()) {
        if (object(bucket)) collectBucket(bucket, antigravityGroupLabel(bucket.displayName), idx);
      }
    }
    result.sort((a, b) => (b.group ?? '').localeCompare(a.group ?? '') || (a.minutes ?? 1e9) - (b.minutes ?? 1e9));
  }
  return result;
}

function codexPlan(value: unknown): string | null {
  const plan = text(value, 80);
  if (!plan) return null;
  return ({ pro: 'Pro 200', prolite: 'Pro 100', promax: 'Pro 500', plus: 'Plus', team: 'Team', free: 'Free' } as Record<string, string>)[plan.toLowerCase()] ?? plan;
}
function providerCredits(body: JsonObject): Credits | null {
  const credits = object(body.credits) ? body.credits : null;
  return credits ? { balance: finite(credits.balance), unlimited: credits.unlimited === true } : null;
}

function codexContext(entry: JsonObject) {
  const idToken = object(entry.id_token) ? entry.id_token : {};
  const chatgptAccountId = text(entry.account_id ?? entry.chatgpt_account_id ?? idToken.chatgpt_account_id, 256);
  const headers: Record<string, string> = {
    Authorization: 'Bearer $TOKEN$',
    'Content-Type': 'application/json',
    'OpenAI-Beta': 'codex-1',
    Originator: 'Codex Desktop',
    ...(chatgptAccountId ? { 'Chatgpt-Account-Id': chatgptAccountId } : {}),
  };
  return { idToken, chatgptAccountId, headers };
}

const CREDIT_REDEEM_NAMESPACE = Buffer.from([111, 28, 42, 158, 45, 75, 76, 30, 154, 127, 59, 141, 94, 12, 26, 66]);
const REDEEM_OUTCOMES = new Set(['reset', 'already_redeemed', 'nothing_to_reset', 'no_credit'] as const);

function creditRedeemRequestId(accountId: string, creditId: string): string {
  const bytes = createHash('sha1').update(CREDIT_REDEEM_NAMESPACE).update(`${accountId}:${creditId}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function readQuota(baseUrl: string, key: string, entry: JsonObject, account: Account, signal?: AbortSignal, fetcher?: ApiFetch): Promise<Rich> {
  const observedAt = Date.now();
  if (account.provider !== 'codex' && account.provider !== 'claude' && account.provider !== 'antigravity') return { windows: [], observedAt, error: 'Quota refresh is unsupported for this provider.' };
  try {
    const codex = codexContext(entry);
    const projectId = account.provider === 'antigravity' ? text(entry.project_id, 256) : null;
    if (account.provider === 'antigravity' && !projectId) return { windows: [], observedAt, error: 'No Antigravity project reported on credential.' };
    const headers: Record<string, string> = account.provider === 'codex'
      ? codex.headers
      : account.provider === 'claude'
        ? { Authorization: 'Bearer $TOKEN$', 'Content-Type': 'application/json', 'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': 'claude-code/2.1.273' }
        : { Authorization: 'Bearer $TOKEN$', 'Content-Type': 'application/json', 'User-Agent': `antigravity/hub/2.24.0 (aidev_client; os_type=${process.platform}; arch=${process.arch}; cl=963137146)` };
    const url = account.provider === 'codex' ? CODEX_USAGE_URL : account.provider === 'claude' ? CLAUDE_USAGE_URL : ANTIGRAVITY_SUMMARY_URL;
    const body = await apiCall(baseUrl, key, entry, url, headers, signal, fetcher, projectId ? { project: projectId } : undefined);
    const windows = providerWindows(account.provider, body, observedAt);
    if (!windows.length) return { windows: [], observedAt, error: 'Provider returned no supported quota windows.' };
    let resetEntitlements: Rich['resetEntitlements'];
    if (account.provider === 'codex') {
      const creditSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(2000)]) : AbortSignal.timeout(2000);
      try {
        const creditBody = await apiCall(baseUrl, key, entry, CODEX_RESET_CREDITS_URL, codex.headers, creditSignal, fetcher);
        const credits = Array.isArray(creditBody.credits) ? creditBody.credits.filter(object) : [];
        const available = credits
          .filter(item => item.reset_type === 'codex_rate_limits' && item.status === 'available' && (timestamp(item.expires_at) ?? 0) > Date.now())
          .sort((a, b) => (timestamp(a.expires_at) ?? Infinity) - (timestamp(b.expires_at) ?? Infinity));
        const nextCreditId = text(available[0]?.id, 256);
        resetEntitlements = {
          available: available.length,
          applicable: available.length,
          expiresAt: available.map(item => timestamp(item.expires_at)),
          ...(nextCreditId ? { nextCreditId } : {}),
        };
      } catch (error) {
        if (error instanceof DirectFailure && (error.reason === 'auth' || error.reason === 'forbidden')) throw error;
        /* Reset entitlements are optional; keep quota windows when this request fails. */
      }
    }
    const plan = account.provider === 'codex' ? codexPlan(body.plan_type ?? codex.idToken.plan_type ?? codex.idToken.chatgpt_plan_type) : null;
    return { windows, plan, credits: providerCredits(body), ...(resetEntitlements ? { resetEntitlements } : {}), observedAt };
  } catch (error) {
    if (error instanceof DirectFailure && (error.reason === 'auth' || error.reason === 'forbidden')) throw error;
    if (error instanceof DirectFailure) return { windows: [], observedAt, error: directErrorMessage(error), ...(error.retryAt ? { retryAt: error.retryAt } : {}) };
    return { windows: [], observedAt, error: 'Provider quota response could not be read.' };
  }
}

export type RedeemOutcome = 'reset' | 'already_redeemed' | 'nothing_to_reset' | 'no_credit';

/** Consume one Codex rate-limit reset credit and clear the credential cooldown in CPA on success. */
export async function redeemResetCredit(
  baseUrl: string,
  key: string,
  entry: JsonObject,
  account: Account,
  creditId: string,
  signal?: AbortSignal,
  fetcher?: ApiFetch,
): Promise<{ outcome: RedeemOutcome; warning?: string }> {
  if (account.provider !== 'codex') throw new DirectFailure('schema');
  const trimmedCreditId = text(creditId, 256);
  if (!trimmedCreditId) throw new DirectFailure('schema');
  const codex = codexContext(entry);
  const stableId = codex.chatgptAccountId ?? text(entry.id ?? entry.name, 256) ?? account.identity.authIndex ?? '';
  const body = await apiCall(
    baseUrl,
    key,
    entry,
    `${CODEX_RESET_CREDITS_URL}/consume`,
    codex.headers,
    signal,
    fetcher,
    { redeem_request_id: creditRedeemRequestId(stableId, trimmedCreditId), credit_id: trimmedCreditId },
  );
  const code = text(body.code, 64);
  if (!code || !REDEEM_OUTCOMES.has(code as RedeemOutcome)) throw new DirectFailure('schema');
  const outcome = code as RedeemOutcome;
  if (outcome !== 'reset' && outcome !== 'already_redeemed') return { outcome };

  const authIndex = text(entry.auth_index ?? entry.authIndex, 256);
  if (!authIndex) return { outcome };
  try {
    await requestJson(baseUrl, key, '/reset-quota', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ auth_index: authIndex }),
    }, signal, fetcher);
    return { outcome };
  } catch (error) {
    if (error instanceof DirectFailure && (error.reason === 'auth' || error.reason === 'forbidden')) throw error;
    return { outcome, warning: 'Credit redeemed, but CPA cooldown could not be cleared. Quota will refresh automatically.' };
  }
}
