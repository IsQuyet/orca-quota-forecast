import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import type { Account, CollectorRequest, CollectorResult, Credits, Profile, Rich, Window } from './types.ts';

const MAX_RESPONSE_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 8000;
const MANAGEMENT_PREFIX = '/v8/management';
const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const CODEX_RESET_CREDITS_URL = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits';
const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';

type JsonObject = Record<string, unknown>;
type FetchLike = typeof fetch;

export class DirectFailure extends Error {
  readonly reason: 'profile' | 'missing-key' | 'auth' | 'forbidden' | 'rate-limit' | 'provider-auth' | 'provider-forbidden' | 'provider-rate-limit' | 'provider-http' | 'redirect' | 'timeout' | 'network' | 'http' | 'schema' | 'size' | 'secret-protection';
  readonly status?: number;
  readonly retryAt?: number;
  constructor(reason: DirectFailure['reason'], status?: number, retryAt?: number) {
    super(reason);
    this.reason = reason;
    if (status !== undefined) this.status = status;
    if (retryAt !== undefined && Number.isFinite(retryAt)) this.retryAt = retryAt;
  }
}

function loopback(host: string): boolean {
  const value = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (value === 'localhost' || value === '::1') return true;
  if (isIP(value) === 4 && value.startsWith('127.')) {
    const octets = value.split('.');
    return octets.length === 4 && octets.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255);
  }
  return false;
}

/** Validates the only management origin to which a stored key may be sent. */
export function canonicalBaseUrl(input: unknown): string {
  if (typeof input !== 'string' || input.length > 2048 || /[\x00-\x20\x7f]/.test(input)) throw new DirectFailure('profile');
  let url: URL;
  try { url = new URL(input); } catch { throw new DirectFailure('profile'); }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.search || url.hash || !url.hostname || url.pathname !== '/') {
    throw new DirectFailure('profile');
  }
  if (url.protocol === 'http:' && !loopback(url.hostname)) throw new DirectFailure('profile');
  if (url.port && (!/^\d{1,5}$/.test(url.port) || Number(url.port) < 1 || Number(url.port) > 65535)) throw new DirectFailure('profile');
  return url.origin;
}

export function directSecretKey(profile: Profile): string {
  if (profile.transport !== 'direct') throw new DirectFailure('profile');
  const binding = `${profile.id}\0${canonicalBaseUrl(profile.baseUrl)}\0${profile.revision}`;
  return `cpa-management-${createHash('sha256').update(binding).digest('hex')}`;
}

function object(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function text(value: unknown, max = 1024): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/[\x00-\x1f\x7f]/g, '').trim();
  return clean ? clean.slice(0, max) : null;
}
function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
function bool(value: unknown): boolean | null { return typeof value === 'boolean' ? value : null; }
function timestamp(value: unknown): number | null {
  const number = finite(value);
  if (number !== null) return number > 0 ? (number < 1e12 ? number * 1000 : number) : null;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}
function retryAt(value: unknown, now = Date.now()): number | null {
  const raw = Array.isArray(value) ? value[0] : value;
  const seconds = typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : null;
  if (seconds !== null && Number.isFinite(seconds)) return now + Math.min(86400, Math.max(0, seconds)) * 1000;
  const absolute = typeof raw === 'string' ? Date.parse(raw) : Number.NaN;
  return Number.isFinite(absolute) && absolute > now ? Math.min(absolute, now + 86400000) : null;
}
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
function normalizeAccount(entry: JsonObject, observedAt: number): Account | null {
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

async function readBody(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw new DirectFailure('size');
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) { await reader.cancel(); throw new DirectFailure('size'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const merged = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder('utf-8', { fatal: true }).decode(merged);
}

export function directErrorMessage(failure: DirectFailure): string {
  switch (failure.reason) {
    case 'profile': return 'CPA address is invalid or unsafe. Use HTTPS, or HTTP on localhost/127.0.0.1/::1.';
    case 'missing-key': return 'Add the CPA Management API key for this connection.';
    case 'secret-protection': return 'Orca secure secret storage is unavailable; the management key was not saved.';
    case 'auth': return 'CPA rejected the Management API key (401). Check the key for this CPA address.';
    case 'forbidden': return 'CPA refused remote management access (403). Check its remote-management settings.';
    case 'rate-limit': return 'CPA rate-limited the request (429). Wait before retrying.';
    case 'provider-auth': return 'The provider rejected its quota request (401); the CPA Management API key is still valid.';
    case 'provider-forbidden': return 'The provider refused its quota request (403).';
    case 'provider-rate-limit': return 'The provider rate-limited its quota request (429). Retry later.';
    case 'provider-http': return `The provider quota request returned HTTP ${failure.status ?? 'error'}.`;
    case 'redirect': return 'CPA redirected the request; redirects are blocked to protect the management key.';
    case 'timeout': return 'CPA did not respond before the request timeout.';
    case 'network': return 'Could not connect to CPA. Check the address and network path.';
    case 'schema': return 'CPA returned an unsupported Management API response.';
    case 'size': return 'CPA response exceeded the 1 MiB safety limit.';
    case 'http': return `CPA returned HTTP ${failure.status ?? 'error'}.`;
  }
}

function shouldAbort(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function requestJson(baseUrl: string, key: string, path: string, init: RequestInit = {}, signal?: AbortSignal, fetcher: FetchLike = fetch): Promise<unknown> {
  const origin = canonicalBaseUrl(baseUrl);
  const url = new URL(`${MANAGEMENT_PREFIX}${path}`, origin);
  if (url.origin !== origin || !url.pathname.startsWith(`${MANAGEMENT_PREFIX}/`)) throw new DirectFailure('profile');
  let response: Response;
  try {
    response = await fetcher(url, {
      ...init, signal: shouldAbort(signal), redirect: 'manual', cache: 'no-store',
      headers: { Accept: 'application/json', Authorization: `Bearer ${key}`, ...(init.headers ?? {}) },
    });
  } catch (error) {
    if (signal?.aborted) throw new DirectFailure('network');
    if (error instanceof Error && error.name === 'TimeoutError') throw new DirectFailure('timeout');
    throw new DirectFailure('network');
  }
  if (response.status >= 300 && response.status < 400) throw new DirectFailure('redirect', response.status);
  if (response.status === 401) throw new DirectFailure('auth', 401);
  if (response.status === 403) throw new DirectFailure('forbidden', 403);
  if (response.status === 429) throw new DirectFailure('rate-limit', 429, retryAt(response.headers.get('retry-after') ?? undefined) ?? undefined);
  if (!response.ok) throw new DirectFailure('http', response.status);
  try { return JSON.parse(await readBody(response, MAX_RESPONSE_BYTES)) as unknown; }
  catch (error) { if (error instanceof DirectFailure) throw error; throw new DirectFailure('schema'); }
}

function resultAccounts(value: unknown): { files: JsonObject[]; observedAt: number } {
  if (!object(value) || !Array.isArray(value.files) || value.files.length > 500 || value.files.some(item => !object(item))) throw new DirectFailure('schema');
  return { files: value.files as JsonObject[], observedAt: timestamp(value.observed_at ?? value.observedAt) ?? Date.now() };
}

function responseHeader(headers: unknown, name: string): unknown {
  if (!object(headers)) return undefined;
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return entry?.[1];
}

async function apiCall(baseUrl: string, key: string, entry: JsonObject, url: string, headers: Record<string, string>, signal?: AbortSignal, fetcher?: FetchLike): Promise<JsonObject> {
  const authIndex = text(entry.auth_index ?? entry.authIndex, 256);
  if (!authIndex) throw new DirectFailure('schema');
  const outer = await requestJson(baseUrl, key, '/requests/api-call', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ auth_index: authIndex, method: 'GET', url, header: headers }),
  }, signal, fetcher);
  if (!object(outer) || !Number.isInteger(outer.status_code) || typeof outer.body !== 'string' || outer.body.length > MAX_RESPONSE_BYTES) throw new DirectFailure('schema');
  const status = outer.status_code as number;
  const providerRetryAt = retryAt(responseHeader(outer.header, 'retry-after')) ?? undefined;
  if (status === 401) throw new DirectFailure('provider-auth', 401, providerRetryAt);
  if (status === 403) throw new DirectFailure('provider-forbidden', 403, providerRetryAt);
  if (status === 429) throw new DirectFailure('provider-rate-limit', 429, providerRetryAt);
  if (status < 200 || status >= 300) throw new DirectFailure('provider-http', status);
  try {
    const parsed: unknown = JSON.parse(outer.body);
    if (!object(parsed)) throw new Error();
    return parsed;
  } catch { throw new DirectFailure('schema'); }
}

function providerWindows(provider: string, body: JsonObject, observedAt: number): Window[] {
  const result: Window[] = [];
  const add = (id: string, label: string, used: unknown, reset: unknown, minutes: unknown) => {
    const percent = finite(used);
    const windowMinutes = finite(minutes);
    result.push({ id, label, usedPercent: percent === null ? null : Math.max(0, Math.min(100, percent)), resetAt: timestamp(reset), observedAt, ...(windowMinutes && windowMinutes > 0 ? { minutes: windowMinutes } : {}) });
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

async function richRead(baseUrl: string, key: string, entry: JsonObject, account: Account, signal?: AbortSignal, fetcher?: FetchLike): Promise<Rich> {
  const observedAt = Date.now();
  if (account.provider !== 'codex' && account.provider !== 'claude') return { windows: [], observedAt, error: 'Quota refresh is unsupported for this provider.' };
  try {
    const idToken = object(entry.id_token) ? entry.id_token : {};
    const accountId = text(entry.account_id ?? entry.chatgpt_account_id ?? idToken.chatgpt_account_id, 256);
    const headers: Record<string, string> = account.provider === 'codex'
      ? { Authorization: 'Bearer $TOKEN$', 'Content-Type': 'application/json', 'OpenAI-Beta': 'codex-1', Originator: 'Codex Desktop', ...(accountId ? { 'Chatgpt-Account-Id': accountId } : {}) }
      : { Authorization: 'Bearer $TOKEN$', 'Content-Type': 'application/json', 'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': 'claude-code/2.1.273' };
    const body = await apiCall(baseUrl, key, entry, account.provider === 'codex' ? CODEX_USAGE_URL : CLAUDE_USAGE_URL, headers, signal, fetcher);
    const windows = providerWindows(account.provider, body, observedAt);
    if (!windows.length) return { windows: [], observedAt, error: 'Provider returned no supported quota windows.' };
    let resetEntitlements: Rich['resetEntitlements'];
    if (account.provider === 'codex') {
      const creditHeaders = { ...headers, 'OpenAI-Beta': 'codex-1', Originator: 'Codex Desktop' };
      const creditSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(2000)]) : AbortSignal.timeout(2000);
      try {
        const creditBody = await apiCall(baseUrl, key, entry, CODEX_RESET_CREDITS_URL, creditHeaders, creditSignal, fetcher);
        const credits = Array.isArray(creditBody.credits) ? creditBody.credits.filter(object) : [];
        const available = credits.filter(item => item.reset_type === 'codex_rate_limits' && item.status === 'available' && (timestamp(item.expires_at) ?? 0) > Date.now());
        resetEntitlements = { available: available.length, applicable: available.length, expiresAt: available.map(item => timestamp(item.expires_at)) };
      } catch { /* Reset entitlements are optional; keep the quota windows when this request fails. */ }
    }
    const plan = account.provider === 'codex' ? codexPlan(body.plan_type ?? idToken.plan_type ?? idToken.chatgpt_plan_type) : null;
    return { windows, plan, credits: providerCredits(body), ...(resetEntitlements ? { resetEntitlements } : {}), observedAt };
  } catch (error) {
    if (error instanceof DirectFailure && (error.reason === 'auth' || error.reason === 'forbidden')) throw error;
    if (error instanceof DirectFailure) return { windows: [], observedAt, error: directErrorMessage(error), ...(error.reason === 'rate-limit' || error.reason === 'provider-rate-limit' ? { retryAt: error.retryAt ?? Date.now() + 60_000 } : {}) };
    return { windows: [], observedAt, error: 'Provider quota response could not be read.' };
  }
}

function findCredential(files: JsonObject[], account: Account): JsonObject {
  const matches = files.filter(entry => text(entry.name ?? entry.id) === account.identity.name && text(entry.auth_index ?? entry.authIndex) === account.identity.authIndex);
  if (matches.length !== 1) throw new DirectFailure('schema');
  return matches[0]!;
}

/** Direct CPA Management API transport. The key stays in the worker/Orca Secrets API. */
export async function runDirect(request: CollectorRequest, key: string | null, signal?: AbortSignal, fetcher?: FetchLike): Promise<CollectorResult> {
  if (request.profile.transport !== 'direct') throw new DirectFailure('profile');
  if (!key) return { error: directErrorMessage(new DirectFailure('missing-key')), code: 'missing-key' };
  try {
    const payload = await requestJson(request.profile.baseUrl, key, '/credentials', {}, signal, fetcher);
    const listed = resultAccounts(payload);
    const accounts = listed.files.flatMap(entry => {
      const normalized = normalizeAccount(entry, listed.observedAt);
      return normalized ? [normalized] : [];
    });
    if (request.operation === 'read') return { accounts, observedAt: listed.observedAt };
    const target = request.identity ? { key: '', identity: request.identity } as Account : null;
    const account = target && accounts.find(item => item.identity.name === target.identity.name && item.identity.authIndex === target.identity.authIndex);
    if (!account || !request.identity?.name || !request.identity.authIndex) return { error: 'Credential identity changed or is ambiguous; refresh the list.', code: 'stale' };
    const raw = findCredential(listed.files, account);
    if (request.operation === 'rich') return { accounts, observedAt: listed.observedAt, rich: await richRead(request.profile.baseUrl, key, raw, account, signal, fetcher) };
    if (typeof request.disabled !== 'boolean') return { error: 'Enabled must be a boolean.', code: 'input' };
    if (account.disabled === request.disabled) return { accounts, observedAt: listed.observedAt, mutation: 'confirmed' };
    let writeFailed = false;
    try {
      const name = text(raw.id ?? raw.name);
      if (!name) throw new DirectFailure('schema');
      await requestJson(request.profile.baseUrl, key, '/credentials/status', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, disabled: request.disabled }),
      }, signal, fetcher);
    } catch (error) {
      if (error instanceof DirectFailure && (error.reason === 'auth' || error.reason === 'forbidden')) throw error;
      writeFailed = true;
    }
    const verify = resultAccounts(await requestJson(request.profile.baseUrl, key, '/credentials', {}, signal, fetcher));
    const confirmedEntry = findCredential(verify.files, account);
    const confirmed = bool(confirmedEntry.disabled) === request.disabled;
    const verifiedAccounts = verify.files.flatMap(entry => {
      const normalized = normalizeAccount(entry, verify.observedAt);
      return normalized ? [normalized] : [];
    });
    return { accounts: verifiedAccounts, observedAt: verify.observedAt, mutation: confirmed ? 'confirmed' : writeFailed ? 'unconfirmed' : 'not_applied' };
  } catch (error) {
    if (error instanceof DirectFailure) {
      const authRejected = error.reason === 'auth' || error.reason === 'forbidden';
      return { error: directErrorMessage(error), code: error.reason, ...(authRejected ? { authRejected: true } : {}), ...(error.reason === 'rate-limit' ? { retryAt: error.retryAt ?? Date.now() + 60_000 } : {}) };
    }
    return { error: 'CPA response could not be processed.', code: 'schema' };
  }
}

export async function testDirectConnection(baseUrl: string, key: string, signal?: AbortSignal, fetcher?: FetchLike): Promise<{ accountCount: number }> {
  const payload = await requestJson(baseUrl, key, '/credentials', {}, signal, fetcher);
  return { accountCount: resultAccounts(payload).files.length };
}
