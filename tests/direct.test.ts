import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runDirect, testDirectConnection } from '../src/cpa/index.ts';
import { canonicalBaseUrl, directSecretKey } from '../src/cpa/profile.ts';
import { parseProfiles } from '../src/profiles.ts';

const directProfile = (baseUrl = 'https://cpa.example.test') => {
  const parsed = parseProfiles(JSON.stringify([{ id: 'cpa-main', label: 'CPA Main', transport: 'direct', baseUrl }]))[0]!;
  if (parsed.transport !== 'direct') throw new Error('Expected direct profile');
  return parsed;
};
const credentials = [{ id: 'codex-account', auth_index: 'auth-1', name: 'codex.json', provider: 'codex', email: 'dev@example.test', status: 'ready', disabled: false,
  id_token: { chatgpt_account_id: 'org-1', plan_type: 'plus' } }];

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
}

test('Direct Base URL accepts HTTPS and loopback HTTP, rejects credential forwarding to public HTTP', () => {
  assert.equal(canonicalBaseUrl('https://cpa.example.test/'), 'https://cpa.example.test');
  assert.equal(canonicalBaseUrl('http://127.0.0.1:8317'), 'http://127.0.0.1:8317');
  assert.equal(canonicalBaseUrl('http://localhost:8317'), 'http://localhost:8317');
  assert.equal(canonicalBaseUrl('http://[::1]:8317'), 'http://[::1]:8317');
  for (const value of ['http://cpa.example.test:8317', 'http://user:key@127.0.0.1:8317', 'https://cpa.example.test/path', 'https://cpa.example.test/?x=1', 'file:///tmp/cpa']) {
    assert.throws(() => canonicalBaseUrl(value));
  }
});

test('direct secret slot is bound to profile identity, URL and immutable revision', () => {
  const first = directProfile();
  assert.notEqual(directSecretKey(first), directSecretKey(directProfile('https://other.example.test')));
  assert.notEqual(directSecretKey(first), directSecretKey(parseProfiles(JSON.stringify([{ id: 'other-profile', label: 'CPA Main', transport: 'direct', baseUrl: first.baseUrl }]))[0]!));
});

test('connection test reads the documented v8 credentials endpoint with a bearer key', async () => {
  const calls: { url: string; authorization: string | null; redirect: RequestRedirect | undefined }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), authorization: new Headers(init?.headers).get('authorization'), redirect: init?.redirect });
    return jsonResponse({ observed_at: '2026-12-05T12:00:00Z', files: credentials });
  };
  const result = await testDirectConnection(directProfile().baseUrl, 'management-key-test-only', undefined, fetcher);
  assert.deepEqual(result, { accountCount: 1 });
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0]!.url).pathname, '/v8/management/credentials');
  assert.equal(calls[0]!.authorization, 'Bearer management-key-test-only');
  assert.equal(calls[0]!.redirect, 'manual');
});

test('direct reads never call the provider, expose raw credential fields or consume usage queues', async () => {
  const requested: string[] = [];
  const fetcher: typeof fetch = async input => {
    const url = new URL(String(input)); requested.push(url.pathname);
    return jsonResponse({ observed_at: '2026-12-05T12:00:00Z', files: credentials.map(entry => ({ ...entry, access_token: 'provider-token-secret' })) });
  };
  const profile = directProfile();
  const result = await runDirect({ profile, operation: 'read' }, 'management-key-secret', undefined, fetcher);
  assert.deepEqual(requested, ['/v8/management/credentials']);
  assert.equal(result.accounts?.[0]?.provider, 'codex');
  assert.equal(result.accounts?.[0]?.available, true);
  assert.doesNotMatch(JSON.stringify(result), /provider-token-secret|management-key-secret/);
  assert.ok(!requested.some(path => path.includes('usage/queue')));
});

test('Codex quota refresh uses only the selected credential through the documented CPA API-call route', async () => {
  const calls: { path: string; authorization: string | null; body?: Record<string, unknown> }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const authorization = new Headers(init?.headers).get('authorization');
    if (url.pathname.endsWith('/credentials')) return jsonResponse({ observed_at: Date.now(), files: credentials });
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ path: url.pathname, authorization, body });
    const providerBody = body.url === 'https://chatgpt.com/backend-api/wham/usage'
      ? { plan_type: 'plus', rate_limit: { primary_window: { used_percent: 24, reset_at: 1796500000, limit_window_seconds: 18000 }, secondary_window: { used_percent: 51, reset_at: 1797000000, limit_window_seconds: 604800 } } }
      : { credits: [{ id: 'reset-1', status: 'available', reset_type: 'codex_rate_limits', expires_at: new Date(Date.now() + 86_400_000).toISOString() }] };
    return jsonResponse({ status_code: 200, body: JSON.stringify(providerBody) });
  };
  const profile = directProfile();
  const result = await runDirect({ profile, operation: 'rich', identity: { name: 'codex.json', authIndex: 'auth-1' } }, 'management-key-secret', undefined, fetcher);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.path === '/v8/management/requests/api-call'));
  assert.ok(calls.every(call => call.authorization === 'Bearer management-key-secret'));
  assert.ok(calls.every(call => call.body?.auth_index === 'auth-1'));
  const firstHeaders = calls[0]!.body?.header as Record<string, string>;
  assert.equal(firstHeaders.Authorization, 'Bearer $TOKEN$');
  assert.equal(firstHeaders['Chatgpt-Account-Id'], 'org-1');
  assert.doesNotMatch(JSON.stringify(calls), /provider-token-secret/);
  assert.equal(result.rich?.windows[0]?.usedPercent, 24);
  assert.equal(result.rich?.windows[0]?.minutes, 300);
  assert.equal(result.rich?.plan, 'Plus');
  assert.equal(result.rich?.resetEntitlements?.available, 1);
});

test('Claude API-call percentages remain provider percentages, not fractions or token estimates', async () => {
  const claudeEntry = { ...credentials[0], provider: 'claude', id: 'claude-account', auth_index: 'claude-1', name: 'claude.json' };
  const profile = directProfile();
  const fetcher: typeof fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/credentials')) return jsonResponse({ files: [claudeEntry] });
    return jsonResponse({ status_code: 200, body: JSON.stringify({ five_hour: { utilization: 28, resets_at: '2026-12-05T16:00:00Z' }, seven_day: { utilization: 64, resets_at: '2026-12-08T00:00:00Z' } }) });
  };
  const result = await runDirect({ profile, operation: 'rich', identity: { name: 'claude.json', authIndex: 'claude-1' } }, 'management-key', undefined, fetcher);
  assert.equal(result.rich?.windows[0]?.usedPercent, 28);
  assert.equal(result.rich?.windows[1]?.usedPercent, 64);
});

test('quota batch isolates provider failures by account while rejecting invalid management credentials globally', async () => {
  const profile = directProfile();
  const twoAccounts = [credentials[0]!, { ...credentials[0]!, id: 'second', name: 'second.json', auth_index: 'auth-2', email: 'second@example.test' }];
  const providerFailure: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/credentials')) return jsonResponse({ files: twoAccounts });
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return jsonResponse({ status_code: body.auth_index === 'auth-1' ? 429 : 200, header: { 'Retry-After': ['90'] }, body: JSON.stringify({ rate_limit: { primary_window: { used_percent: 40, reset_at: 1796500000, limit_window_seconds: 18000 } } }) });
  };
  const result = await runDirect({ profile, operation: 'quota-batch', identities: twoAccounts.map(entry => ({ name: entry.name, authIndex: entry.auth_index })) }, 'management-key', undefined, providerFailure);
  assert.equal(result.quotaObservations?.length, 2);
  assert.match(result.quotaObservations?.[0]?.rich.error ?? '', /quota/i);
  assert.ok(result.quotaObservations?.[0]?.rich.retryAt);
  assert.equal(result.quotaObservations?.[1]?.rich.windows[0]?.usedPercent, 40);

  const managementFailure: typeof fetch = async input => new URL(String(input)).pathname.endsWith('/credentials')
    ? jsonResponse({ files: twoAccounts })
    : jsonResponse({ error: 'invalid management key' }, 401);
  const rejected = await runDirect({ profile, operation: 'quota-batch', identities: twoAccounts.map(entry => ({ name: entry.name, authIndex: entry.auth_index })) }, 'management-key', undefined, managementFailure);
  assert.equal(rejected.authRejected, true);
  assert.equal(rejected.code, 'auth');
});

test('CPA auth rejection on optional Codex entitlement lookup pauses authentication', async () => {
  const profile = directProfile();
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/credentials')) return jsonResponse({ files: credentials });
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (body.url === 'https://chatgpt.com/backend-api/wham/usage') {
      return jsonResponse({ status_code: 200, body: JSON.stringify({ plan_type: 'plus', rate_limit: { primary_window: { used_percent: 24, reset_at: 1796500000, limit_window_seconds: 18000 } } }) });
    }
    return jsonResponse({ error: 'invalid management key' }, 401);
  };
  const result = await runDirect({ profile, operation: 'rich', identity: { name: 'codex.json', authIndex: 'auth-1' } }, 'management-key', undefined, fetcher);
  assert.equal(result.authRejected, true);
  assert.equal(result.code, 'auth');
});

test('provider 401 remains a per-account failure, while CPA management 401 pauses authentication', async () => {
  const profile = directProfile();
  const providerUnauthorized: typeof fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/credentials')) return jsonResponse({ files: credentials });
    return jsonResponse({ status_code: 401, header: { 'Retry-After': ['120'] }, body: '{}' });
  };
  const providerFailure = await runDirect({ profile, operation: 'rich', identity: { name: 'codex.json', authIndex: 'auth-1' } }, 'management-key', undefined, providerUnauthorized);
  assert.equal(providerFailure.authRejected, undefined);
  assert.equal(providerFailure.rich?.error, 'The provider rejected its quota request (401); the CPA Management API key is still valid.');

  const managementUnauthorized: typeof fetch = async input => new URL(String(input)).pathname.endsWith('/credentials')
    ? jsonResponse({ files: credentials })
    : jsonResponse({ error: 'invalid management key' }, 401);
  const managementFailure = await runDirect({ profile, operation: 'rich', identity: { name: 'codex.json', authIndex: 'auth-1' } }, 'management-key', undefined, managementUnauthorized);
  assert.equal(managementFailure.authRejected, true);
});

test('direct management redirects are rejected without forwarding a key to another origin', async () => {
  const calls: string[] = [];
  const fetcher: typeof fetch = async input => {
    calls.push(String(input));
    return new Response(null, { status: 302, headers: { Location: 'https://attacker.example/collect' } });
  };
  const result = await runDirect({ profile: directProfile(), operation: 'read' }, 'management-key-secret', undefined, fetcher);
  assert.deepEqual(calls, ['https://cpa.example.test/v8/management/credentials']);
  assert.equal(result.code, 'redirect');
  assert.equal(result.authRejected, undefined);
});

test('a local non-loopback HTTP endpoint is rejected before fetch', async () => {
  let calls = 0;
  const fetcher: typeof fetch = async () => { calls++; return jsonResponse({ files: [] }); };
  const profile = { ...directProfile(), baseUrl: 'http://cpa.example.test:8317' };
  const result = await runDirect({ profile, operation: 'read' }, 'management-key-secret', undefined, fetcher);
  assert.equal(calls, 0);
  assert.equal(result.code, 'profile');
});

test('direct 429 without Retry-After header does not fabricate a lockout timer', async () => {
  const fetcher: typeof fetch = async input => new URL(String(input)).pathname.endsWith('/credentials')
    ? jsonResponse({ files: credentials })
    : jsonResponse({ status_code: 429, body: '{}' });
  const result = await runDirect({ profile: directProfile(), operation: 'rich', identity: { name: 'codex.json', authIndex: 'auth-1' } }, 'management-key-secret', undefined, fetcher);
  assert.equal(result.rich?.retryAt, undefined);
  assert.match(result.rich?.error ?? '', /limit/i);
});

test('Direct CPA Antigravity quota refresh posts project_id and separates grouped buckets', async () => {
  const agyCreds = [{ id: 'agy.json', auth_index: 'agy-1', name: 'agy.json', provider: 'antigravity', email: 'agy@example.test', project_id: 'proj-123', status: 'active', disabled: false }];
  let apiCallPayload: any = null;
  const fetcher: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/credentials')) return jsonResponse({ files: agyCreds });
    apiCallPayload = JSON.parse(String(init?.body ?? '{}'));
    return jsonResponse({
      status_code: 200,
      body: JSON.stringify({
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [
              { bucketId: 'g-5h', window: '5h', remainingFraction: 0.75, resetTime: '2026-12-06T16:00:00Z' },
              { bucketId: 'g-7d', window: 'weekly', remainingFraction: 0.9, resetTime: '2026-12-10T00:00:00Z' },
            ],
          },
          {
            displayName: 'Claude and GPT models',
            buckets: [
              { bucketId: 'c-5h', window: '5h', remainingFraction: 0.25, resetTime: '2026-12-06T16:00:00Z' },
            ],
          },
        ],
      }),
    });
  };
  const result = await runDirect({ profile: directProfile(), operation: 'rich', identity: { name: 'agy.json', authIndex: 'agy-1' } }, 'management-key', undefined, fetcher);
  assert.equal(apiCallPayload.method, 'POST');
  assert.equal(apiCallPayload.data, JSON.stringify({ project: 'proj-123' }));
  assert.equal(result.rich?.windows.length, 3);
  assert.deepEqual(result.rich?.windows.map(w => `${w.group}:${w.minutes}:${Math.round(w.usedPercent ?? -1)}`), [
    'Gemini Models:300:25',
    'Gemini Models:10080:10',
    'Claude & GPT:300:75',
  ]);
});

test('Direct CPA Codex quota prefers earliest-expiring reset credit and redeem clears CPA cooldown', async () => {
  const sooner = new Date(Date.now() + 86_400_000).toISOString();
  const later = new Date(Date.now() + 172_800_000).toISOString();
  let redeemed = false;
  const requests: { path: string; body: Record<string, unknown> }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/credentials')) return jsonResponse({ observed_at: Date.now(), files: credentials });
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    requests.push({ path, body });
    if (path.endsWith('/reset-quota')) return jsonResponse({ status: 'ok' });
    const url = String(body.url ?? '');
    if (url.endsWith('/wham/rate-limit-reset-credits/consume')) {
      const payload = JSON.parse(String(body.data ?? '{}')) as { credit_id?: string; redeem_request_id?: string };
      assert.equal(payload.credit_id, 'reset-early');
      assert.match(payload.redeem_request_id ?? '', /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      redeemed = true;
      return jsonResponse({ status_code: 200, body: JSON.stringify({ code: 'reset' }) });
    }
    if (url.endsWith('/wham/rate-limit-reset-credits')) {
      return jsonResponse({
        status_code: 200,
        body: JSON.stringify({
          credits: redeemed ? [] : [
            { id: 'reset-late', status: 'available', reset_type: 'codex_rate_limits', expires_at: later },
            { id: 'reset-early', status: 'available', reset_type: 'codex_rate_limits', expires_at: sooner },
          ],
        }),
      });
    }
    return jsonResponse({
      status_code: 200,
      body: JSON.stringify({
        plan_type: 'plus',
        rate_limit: { primary_window: { used_percent: redeemed ? 0 : 100, reset_at: 1796500000, limit_window_seconds: 18000 } },
      }),
    });
  };

  const profile = directProfile();
  const identity = { name: 'codex.json', authIndex: 'auth-1' };
  const before = await runDirect({ profile, operation: 'rich', identity }, 'management-key-secret', undefined, fetcher);
  assert.equal(before.rich?.resetEntitlements?.available, 2);
  assert.equal(before.rich?.resetEntitlements?.nextCreditId, 'reset-early');

  requests.length = 0;
  const after = await runDirect({ profile, operation: 'redeem', identity, creditId: 'reset-early' }, 'management-key-secret', undefined, fetcher);
  assert.equal(after.redeemOutcome, 'reset');
  assert.equal(after.redeemWarning, undefined);
  assert.equal(after.rich?.windows[0]?.usedPercent, 0);
  assert.equal(after.rich?.resetEntitlements?.available, 0);
  assert.equal(after.rich?.resetEntitlements?.nextCreditId, undefined);
  assert.ok(requests.some(req => req.path.endsWith('/reset-quota') && req.body.auth_index === 'auth-1'));
});

test('Direct CPA redeem warns without failing when /reset-quota rejects and skips cooldown clear on nothing_to_reset', async () => {
  let code: string = 'nothing_to_reset';
  let resetQuotaCalled = false;
  const fetcher: typeof fetch = async input => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/credentials')) return jsonResponse({ files: credentials });
    if (path.endsWith('/reset-quota')) {
      resetQuotaCalled = true;
      return jsonResponse({ error: 'temporary failure' }, 500);
    }
    return jsonResponse({ status_code: 200, body: JSON.stringify({ code }) });
  };
  const profile = directProfile();
  const identity = { name: 'codex.json', authIndex: 'auth-1' };

  const idle = await runDirect({ profile, operation: 'redeem', identity, creditId: 'reset-1' }, 'management-key', undefined, fetcher);
  assert.equal(idle.redeemOutcome, 'nothing_to_reset');
  assert.equal(resetQuotaCalled, false);

  code = 'reset';
  const warned = await runDirect({ profile, operation: 'redeem', identity, creditId: 'reset-1' }, 'management-key', undefined, fetcher);
  assert.equal(warned.redeemOutcome, 'reset');
  assert.equal(resetQuotaCalled, true);
  assert.match(warned.redeemWarning ?? '', /CPA cooldown could not be cleared/);
});
