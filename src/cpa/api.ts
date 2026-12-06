import { DirectFailure } from './errors.ts';
import { canonicalBaseUrl } from './profile.ts';
import { object, retryAt, text } from './values.ts';
import type { JsonObject } from './values.ts';

const MAX_RESPONSE_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 8000;
const MANAGEMENT_PREFIX = '/v8/management';
export type ApiFetch = typeof fetch;

async function readBody(response: Response): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) throw new DirectFailure('size');
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) { await reader.cancel(); throw new DirectFailure('size'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const merged = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder('utf-8', { fatal: true }).decode(merged);
}

function withTimeout(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export async function requestJson(baseUrl: string, key: string, path: string, init: RequestInit = {}, signal?: AbortSignal, fetcher: ApiFetch = fetch): Promise<unknown> {
  const origin = canonicalBaseUrl(baseUrl);
  const url = new URL(`${MANAGEMENT_PREFIX}${path}`, origin);
  if (url.origin !== origin || !url.pathname.startsWith(`${MANAGEMENT_PREFIX}/`)) throw new DirectFailure('profile');
  let response: Response;
  try {
    response = await fetcher(url, {
      ...init, signal: withTimeout(signal), redirect: 'manual', cache: 'no-store',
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
  try { return JSON.parse(await readBody(response)) as unknown; }
  catch (error) { if (error instanceof DirectFailure) throw error; throw new DirectFailure('schema'); }
}

function responseHeader(headers: unknown, name: string): unknown {
  if (!object(headers)) return undefined;
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return entry?.[1];
}

export async function apiCall(baseUrl: string, key: string, entry: JsonObject, url: string, headers: Record<string, string>, signal?: AbortSignal, fetcher?: ApiFetch, data?: JsonObject): Promise<JsonObject> {
  const authIndex = text(entry.auth_index ?? entry.authIndex, 256);
  if (!authIndex) throw new DirectFailure('schema');
  const outer = await requestJson(baseUrl, key, '/requests/api-call', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ auth_index: authIndex, method: data ? 'POST' : 'GET', url, header: headers, ...(data ? { data: JSON.stringify(data) } : {}) }),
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
