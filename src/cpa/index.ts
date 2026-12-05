import { requestJson, type ApiFetch } from './api.ts';
import { parseCredentialList, normalizeAccount, findCredential } from './credentials.ts';
import { DirectFailure, directErrorMessage } from './errors.ts';
import { readQuota } from './quota.ts';
import { bool, text } from './values.ts';
import type { CollectorRequest, CollectorResult } from '../types.ts';

/** Direct CPA Management API transport. The key stays in the worker/Orca Secrets API. */
export async function runDirect(request: CollectorRequest, key: string | null, signal?: AbortSignal, fetcher?: ApiFetch): Promise<CollectorResult> {
  if (request.profile.transport !== 'direct') throw new DirectFailure('profile');
  if (!key) return { error: directErrorMessage(new DirectFailure('missing-key')), code: 'missing-key' };
  try {
    const listed = parseCredentialList(await requestJson(request.profile.baseUrl, key, '/credentials', {}, signal, fetcher));
    const accounts = listed.files.flatMap(entry => {
      const normalized = normalizeAccount(entry, listed.observedAt);
      return normalized ? [normalized] : [];
    });
    if (request.operation === 'read') return { accounts, observedAt: listed.observedAt };
    if (request.operation === 'quota-batch') {
      const identities = request.identities;
      if (!Array.isArray(identities) || identities.length > 500) return { error: 'Quota refresh request is invalid.', code: 'input' };
      const targets = identities.flatMap(identity => {
        if (!identity?.name || !identity.authIndex) return [];
        const account = accounts.find(item => item.identity.name === identity.name && item.identity.authIndex === identity.authIndex);
        return account ? [{ account, raw: findCredential(listed.files, account) }] : [];
      });
      const observations: NonNullable<CollectorResult['quotaObservations']> = [];
      let next = 0;
      let fatalError: unknown;
      const workers = Array.from({ length: Math.min(4, targets.length) }, async () => {
        while (next < targets.length && fatalError === undefined && !signal?.aborted) {
          const index = next++;
          const target = targets[index]!;
          try {
            observations[index] = { identity: target.account.identity, rich: await readQuota(request.profile.baseUrl, key, target.raw, target.account, signal, fetcher) };
          } catch (error) {
            if (signal?.aborted) { fatalError = error; return; }
            if (error instanceof DirectFailure && (error.reason === 'auth' || error.reason === 'forbidden')) { fatalError = error; return; }
            const retryAt = error instanceof DirectFailure && (error.reason === 'rate-limit' || error.reason === 'provider-rate-limit') ? error.retryAt ?? Date.now() + 60_000 : undefined;
            observations[index] = { identity: target.account.identity, rich: { windows: [], observedAt: Date.now(), error: 'Could not read this credential quota.', ...(retryAt ? { retryAt } : {}) } };
          }
        }
      });
      await Promise.all(workers);
      if (fatalError !== undefined) throw fatalError;
      return { accounts, observedAt: listed.observedAt, quotaObservations: observations };
    }
    const target = request.identity ? { key: '', identity: request.identity } : null;
    const account = target && accounts.find(item => item.identity.name === target.identity.name && item.identity.authIndex === target.identity.authIndex);
    if (!account || !request.identity?.name || !request.identity.authIndex) return { error: 'Credential identity changed or is ambiguous; refresh the list.', code: 'stale' };
    const raw = findCredential(listed.files, account);
    if (request.operation === 'rich') return { accounts, observedAt: listed.observedAt, rich: await readQuota(request.profile.baseUrl, key, raw, account, signal, fetcher) };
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
    const verify = parseCredentialList(await requestJson(request.profile.baseUrl, key, '/credentials', {}, signal, fetcher));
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

export async function testDirectConnection(baseUrl: string, key: string, signal?: AbortSignal, fetcher?: ApiFetch): Promise<{ accountCount: number }> {
  const payload = await requestJson(baseUrl, key, '/credentials', {}, signal, fetcher);
  return { accountCount: parseCredentialList(payload).files.length };
}
