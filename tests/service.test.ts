import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OperationFailure } from '../src/failure.ts';
import { Controller } from '../src/service.ts';
import { parseProfiles } from '../src/profiles.ts';
import { displayWindows, isFresh, summary } from '../src/summary.ts';
import { strictJson } from './strict-json.ts';
import type { Account, CollectorRequest, CollectorResult, Store } from '../src/types.ts';

const profiles = parseProfiles(JSON.stringify([
  { id: 'local', label: 'Local', transport: 'local', configPath: '~/config.json', baseUrl: 'http://127.0.0.1:8318' },
  { id: 'remote', label: 'Remote CPA', transport: 'direct', baseUrl: 'https://cpa.example.test' },
]));
const account = { key: 'entry-a', identity: { name: 'a.json', authIndex: 'a' }, provider: 'codex', email: 'a@example.test', name: 'a.json',
  disabled: false, available: true, status: 'active', requiresSignIn: false, quotaBlocked: false, unavailable: false,
  windows: [], modelWindows: [], cooldowns: [], recent: [], priority: 10, credits: null, plan: null } satisfies Account;
function memory(): Store & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return { data, get: async key => structuredClone(data.get(key)), set: async (key, value) => { data.set(key, structuredClone(value)); } };
}
const good = (): CollectorResult => ({ accounts: [structuredClone(account)], observedAt: Date.now() });
async function setup(transport = async (_request: CollectorRequest): Promise<CollectorResult> => good(), store = memory()) {
  const controller = new Controller(profiles, store, transport);
  await controller.initialize();
  await controller.select('local');
  return { controller, store, snapshot: controller.view().snapshot! };
}
function target(snapshot: { profileId: string; revision: string; snapshotId: string }) {
  return { profileId: snapshot.profileId, revision: snapshot.revision, snapshotId: snapshot.snapshotId, key: account.key };
}

test('panel initial state and host snapshots can cross Orca strict JSON validation', async () => {
  const controller = new Controller(profiles, memory(), async () => good());
  await controller.initialize();
  try {
    strictJson(controller.view());
    strictJson(await controller.select('local'));
    strictJson(await controller.details(target(controller.view().snapshot!)));
  } finally { controller.dispose(); }
});

test('partial rich responses do not introduce undefined metadata into panel snapshots', async () => {
  const { controller, snapshot } = await setup(async request => ({ ...good(), ...(request.operation === 'rich' ? { rich: { windows: [], observedAt: Date.now() } } : {}) }));
  try {
    const result = await controller.details(target(snapshot));
    strictJson(result);
    assert.equal(result.snapshot!.accounts[0]!.rich!.plan, null);
    assert.equal(result.snapshot!.accounts[0]!.rich!.credits, null);
    assert.equal(result.snapshot!.accounts[0]!.rich!.resetEntitlements, null);
  } finally { controller.dispose(); }
});

test('rejects wrong host or revision before dispatching a mutation while allowing refreshed snapshots', async () => {
  const calls: CollectorRequest[] = []; let changed = false;
  const { controller, snapshot } = await setup(async request => { calls.push(request); const result = good(); if (changed) result.accounts![0]!.status = 'changed'; return result; });
  await assert.rejects(controller.toggle({ ...target(snapshot), revision: 'old', disabled: true }), /Selected host changed/);
  changed = true; await controller.refresh();
  await controller.toggle({ ...target(snapshot), disabled: true });
  await controller.select('remote');
  await assert.rejects(controller.toggle({ ...target(controller.view().snapshot!), profileId: 'local', disabled: true }), /Selected host changed/);
  assert.equal(calls.filter(x => x.operation === 'toggle').length, 1);
  controller.dispose();
});

test('outer rejection persists across restart and only explicit retry makes one request', async () => {
  let calls = 0;
  const store = memory();
  const transport = async (): Promise<CollectorResult> => { calls++; return { error: 'Management authentication rejected', authRejected: true }; };
  const first = await setup(transport, store);
  await first.controller.refresh();
  assert.equal(calls, 1);
  first.controller.dispose();
  const second = new Controller(profiles, store, transport);
  await second.initialize();
  await second.refresh();
  assert.equal(calls, 1);
  await second.retryAuthentication(profiles[0]!.revision);
  assert.equal(calls, 2);
  await second.refresh();
  assert.equal(calls, 2);
  second.dispose();
});

test('ambiguous write surfaces mutationError without locking switch and subsequent refresh reconciles', async () => {
  let applied = false; let patches = 0;
  const store = memory();
  const transport = async (request: CollectorRequest): Promise<CollectorResult> => {
    if (request.operation === 'toggle') { patches++; applied = true; throw new Error('lost response'); }
    const result = good(); result.accounts![0]!.disabled = applied; return result;
  };
  const { controller, snapshot } = await setup(transport, store);
  await controller.toggle({ ...target(snapshot), disabled: true });
  assert.match(controller.view().snapshot!.accounts[0]!.mutationError ?? '', /Could not confirm Enabled change/);
  assert.equal(controller.view().snapshot!.pending, 0);
  await controller.refresh();
  assert.equal(controller.view().snapshot!.accounts[0]!.disabled, true);
  assert.equal(patches, 1);
  controller.dispose();
});

test('single flight and bounded queue serialize polling, rich reads, and writes', async () => {
  let running = 0; let peak = 0; let reads = 0;
  const { controller } = await setup(async request => {
    running++; peak = Math.max(peak, running);
    await new Promise(resolve => setTimeout(resolve, 5));
    if (request.operation === 'read') reads++;
    running--; return good();
  });
  await Promise.all([controller.refresh(), controller.refresh(), controller.refresh()]);
  assert.equal(peak, 1);
  assert.equal(reads, 2);
  controller.dispose();
});

test('nested provider error preserves basic quota and rich cache prevents navigation storms', async () => {
  let richCalls = 0;
  const { controller, snapshot } = await setup(async request => {
    const result = good();
    result.accounts![0]!.windows = [{ label: 'Primary', usedPercent: 22, resetAt: Date.now() + 5000, observedAt: Date.now() }];
    if (request.operation === 'rich') {
      richCalls++;
      result.rich = { windows: [], observedAt: Date.now(), error: 'Provider authentication rejected (401)' };
    }
    return result;
  });
  await controller.details(target(snapshot));
  await controller.details(target(controller.view().snapshot!));
  const current = controller.view().snapshot!;
  strictJson(controller.view());
  assert.equal(current.rejected, false);
  assert.equal(current.accounts[0]!.windows[0]!.usedPercent, 22);
  assert.equal(richCalls, 1);
  controller.dispose();
});

test('host switch cancels old reads and late response cannot replace new host', async () => {
  let release!: () => void;
  let ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  let slow = false;
  const { controller } = await setup(async request => {
    if (slow && request.profile.id === 'local') { ready(); await new Promise<void>(resolve => { release = resolve; }); }
    return good();
  });
  slow = true;
  const old = controller.refresh();
  await started;
  await controller.select('remote');
  release(); await old;
  assert.equal(controller.view().selectedHost, 'remote');
  assert.equal(controller.view().snapshot!.profileId, 'remote');
  controller.dispose();
});

test('stale counts are unknown and cycle pools aggregate across subscriptions', async () => {
  const { controller } = await setup();
  const now = Date.now();
  const snapshot = controller.view().snapshot!;
  snapshot.observedAt = now;
  snapshot.accounts = [
    { ...structuredClone(account), key: 'plus', email: 'plus@example.test', plan: 'Plus', windows: [
      { id: '5h', label: '5 hours', minutes: 300, usedPercent: 37, observedAt: now, resetAt: now + 64 * 60000 },
      { id: '7d', label: 'Weekly', minutes: 10080, usedPercent: 20, observedAt: now, resetAt: now + 3 * 86400000 },
    ] },
    { ...structuredClone(account), key: 'pro', email: 'pro@example.test', plan: 'Pro 200', available: false, quotaBlocked: true, windows: [
      { id: '5h', label: '5 hours', minutes: 300, usedPercent: 100, observedAt: now, resetAt: now + 120 * 60000 },
      { id: '7d', label: 'Weekly', minutes: 10080, usedPercent: 10, observedAt: now, resetAt: now + 6 * 86400000 },
    ] },
  ];
  const prefs = { mode: 'compact' as const, selected: {} };
  const live = summary('codex', snapshot, prefs, 'Local', now);
  assert.equal(live.text, 'Codex · 3% 5h · 1h4m');
  assert.equal(live.tooltip, 'Codex 1/2 available · 5-hour: 3% left (+2% in 1h4m) · Weekly: 90% left · resets in 3d');
  assert.doesNotMatch(live.tooltip, /@example\.test/);

  snapshot.observedAt = now - 180001;
  assert.equal(isFresh(snapshot, now), false);
  assert.equal(summary('codex', snapshot, prefs, 'Local', now).text, 'Codex —/— · Stale');
  assert.match(summary('codex', snapshot, prefs, 'Local', now).tooltip, /^Codex —\/— · Account availability is out of date\./);
  snapshot.error = 'Transport failed';
  assert.equal(summary('codex', snapshot, prefs, 'Local', now).text, 'Codex —/— · Unavailable');
  controller.dispose();
});

test('Remote Claude status fits Orca tooltip limits with long host and error metadata', async () => {
  const { controller } = await setup();
  try {
    const snapshot = controller.view().snapshot!;
    const observedAt = 1794620296136.135;
    const now = 1794744673891.724;
    snapshot.profileId = 'remote'; snapshot.observedAt = now;
    snapshot.accounts = Array.from({ length: 5 }, (_, index) => ({ ...structuredClone(account),
      key: `entry-${index}`, provider: 'claude', email: 'a'.repeat(35), name: 'b'.repeat(56), available: false,
      windows: [
        { id: '5h', label: '5 hours', minutes: 300, usedPercent: 100, observedAt, resetAt: now + 3600000 },
        { id: '7d', label: 'Weekly', minutes: 10080, usedPercent: 99, observedAt, resetAt: 1795143600000 },
      ],
    }));
    const status = summary('claude', snapshot, { mode: 'detailed' }, 'Remote', now);
    assert.ok(status.text.length <= 64);
    assert.ok(status.tooltip.length <= 256, `Orca rejects tooltip length ${status.tooltip.length}`);
    assert.equal(status.tooltip, 'Claude 0/5 available · 5-hour: 0% left (+100% in 1h) · Weekly: 1% left (+99% in 4d14h) · Updated 1d ago');
    snapshot.accounts[0]!.name = '🦊'.repeat(512);
    const long = summary('claude', snapshot, { mode: 'detailed' }, 'H'.repeat(100), now);
    assert.ok(long.tooltip.length <= 256);
    assert.ok(!/[\uD800-\uDFFF]/u.test(long.tooltip));
    snapshot.error = '🦊'.repeat(200);
    const stale = summary('claude', snapshot, { mode: 'detailed' }, 'Remote', now);
    assert.ok(stale.tooltip.length <= 256);
    assert.ok(!/[\uD800-\uDFFF]/u.test(stale.tooltip));
  } finally { controller.dispose(); }
});

test('status tooltip summarizes aggregate pool availability without credential emails', async () => {
  const { controller } = await setup();
  try {
    const now = Date.now(); const snapshot = controller.view().snapshot!;
    snapshot.observedAt = now;
    snapshot.accounts[0]!.plan = 'Pro 500';
    snapshot.accounts[0]!.windows = [{ id: 'monthly', label: 'Primary', minutes: 43200, usedPercent: 24, observedAt: now, resetAt: now + 259200000 }];
    const ok = summary('codex', snapshot, { mode: 'compact' }, 'Private host', now);
    assert.equal(ok.text, 'Codex · 76% 30d · 3d');
    assert.equal(ok.tooltip, 'Codex 1/1 available · Monthly: 76% left · resets in 3d');
    snapshot.accounts[0]!.windows = [];
    const missing = summary('codex', snapshot, { mode: 'compact' }, 'Private host', now);
    assert.equal(missing.text, 'Codex 1/1 · N/A');
    assert.equal(missing.tooltip, 'Codex 1/1 available · N/A');
    const empty = summary('claude', snapshot, { mode: 'compact' }, 'Private host', now);
    assert.equal(empty.text, 'Claude 0/0 · N/A');
    assert.equal(empty.tooltip, 'Claude 0/0 · N/A');
  } finally { controller.dispose(); }
});

test('status keeps old fallback usage and passed reset honest with concise warnings', async () => {
  const { controller } = await setup();
  try {
    const now = Date.now(); const snapshot = controller.view().snapshot!;
    snapshot.observedAt = now;
    snapshot.accounts[0]!.windows = [{ label: 'Weekly', usedPercent: 99, observedAt: now - 259200000, resetAt: now - 1 }];
    const prefs = { mode: 'compact' as const, selected: {} };
    const old = summary('codex', snapshot, prefs, 'Private host', now);
    assert.equal(old.text, 'Codex · 1% · reset passed');
    assert.match(old.tooltip, /1% left · reset passed · Updated 3d ago/);
    assert.doesNotMatch(old.tooltip, /\.json|observed|deterministic|routing|credential|\d{4}-\d\d-\d\dT/);
    snapshot.rejected = true; snapshot.error = 'Management authentication rejected';
    const rejected = summary('codex', snapshot, prefs, 'Private host', now);
    assert.equal(rejected.text, 'Codex —/— · Authentication failed');
    assert.match(rejected.tooltip, /Could not authenticate/);
    snapshot.rejected = false; snapshot.error = 'Transport failed';
    const unavailable = summary('codex', snapshot, prefs, 'Private host', now);
    assert.equal(unavailable.text, 'Codex —/— · Unavailable');
    assert.match(unavailable.tooltip, /Could not update usage/);
  } finally { controller.dispose(); }
});

test('long account metadata cannot hide stale, passed-reset or failure warnings', async () => {
  const { controller } = await setup();
  try {
    const now = Date.now(); const snapshot = controller.view().snapshot!;
    snapshot.observedAt = now;
    const entry = snapshot.accounts[0]!;
    entry.email = '🦊'.repeat(160) + '@example.test'; entry.plan = 'P'.repeat(300);
    entry.windows = [{ label: 'Weekly', usedPercent: 99, observedAt: now - 259200000, resetAt: now - 1 }];
    snapshot.accounts.push({ ...structuredClone(entry), key: 'entry-b' });
    for (const error of [null, 'Transport failed', 'The change could not be confirmed']) {
      snapshot.error = error ?? undefined;
      for (const rejected of [false, true]) {
        snapshot.rejected = rejected;
        const value = summary('codex', snapshot, { mode: 'compact' }, 'Private host', now);
        assert.ok(value.tooltip.length <= 256);
        assert.ok(!/[\uD800-\uDFFF]/u.test(value.tooltip));
        assert.match(value.tooltip, /1% left · reset passed · Updated 3d ago/);
        assert.doesNotMatch(value.tooltip, /Account [0-9]+|@example\.test/);
        if (rejected) assert.match(value.tooltip, /Could not authenticate/);
        else if (error) {
          assert.match(value.tooltip, /Could not update usage/);
          assert.doesNotMatch(value.tooltip, /Could not connect/);
        }
      }
    }
  } finally { controller.dispose(); }
});

test('weighted Claude cycle pool aggregates available and quota-blocked accounts accurately', async () => {
  const { controller } = await setup();
  try {
    const now = Date.now(); const snapshot = controller.view().snapshot!; snapshot.observedAt = now;
    snapshot.accounts = Array.from({ length: 5 }, (_, index) => ({ ...structuredClone(account), provider: 'claude', key: `entry-${index}`,
      email: `account-${index}@example.test`, plan: 'Pro', available: index === 4, quotaBlocked: index !== 4,
      windows: [{ id: '7d', label: 'Weekly', minutes: 10080, usedPercent: index === 4 ? 22 : 100, resetAt: now + 259200000, observedAt: index === 4 ? now : now - 120000 }] }));
    const preferences = { mode: 'compact' as const, selected: {} as Record<string, string> };
    const value = summary('claude', snapshot, preferences, 'Private host', now);
    // 1/5 active at 78% remaining -> 16% of total pool left; all 5 accounts reset in 3d
    assert.equal(value.text, 'Claude · 16% 7d · 3d');
    assert.match(value.tooltip, /^Claude 1\/5 available · Weekly: 16% left/);
    assert.doesNotMatch(value.tooltip, /@example\.test/);
    snapshot.observedAt = now - 180001;
    assert.equal(summary('claude', snapshot, preferences, 'Private host', now).text, 'Claude —/— · Stale');
  } finally { controller.dispose(); }
});

test('shortest cycle period wins status text while multi-period breakdown appears in tooltip', async () => {
  const { controller } = await setup();
  try {
    const now = Date.now(); const snapshot = controller.view().snapshot!; snapshot.observedAt = now;
    snapshot.accounts = [
      { ...structuredClone(account), key: 'a', email: 'account@organization-1.example.test', plan: 'Team', windows: [
        { id: '7d', label: 'Weekly', minutes: 10080, usedPercent: 26, observedAt: now, resetAt: now + 259200000 },
      ] },
      { ...structuredClone(account), key: 'b', email: 'account@organization-2.example.test', plan: 'Team', windows: [
        { id: '5h', label: '5 hours', minutes: 300, usedPercent: 50, observedAt: now, resetAt: now + 2 * 3600000 },
        { id: '7d', label: 'Weekly', minutes: 10080, usedPercent: 26, observedAt: now, resetAt: now + 259200000 },
      ] },
    ];
    const value = summary('codex', snapshot, { mode: 'detailed' }, 'Private host', now);
    assert.equal(value.text, 'Codex · 50% 5h · 2h');
    assert.equal(value.tooltip, 'Codex 2/2 available · 5-hour: 50% left · resets in 2h · Weekly: 74% left (+26% in 3d)');
  } finally { controller.dispose(); }
});

test('Antigravity status text prioritizes shortest constrained model-group pool and summarizes groups in tooltip', async () => {
  const { controller } = await setup();
  try {
    const now = Date.now(); const snapshot = controller.view().snapshot!; snapshot.observedAt = now;
    snapshot.accounts = [
      { ...structuredClone(account), key: 'agy-1', provider: 'antigravity', email: 'agy1@example.test', plan: 'Personal', windows: [
        { id: 'gemini-300', group: 'Gemini Models', label: '5 hours', minutes: 300, usedPercent: 10, observedAt: now, resetAt: now + 2 * 3600000 },
        { id: 'claude-300', group: 'Claude & GPT', label: '5 hours', minutes: 300, usedPercent: 80, observedAt: now, resetAt: now + 90 * 60000 },
        { id: 'gemini-10080', group: 'Gemini Models', label: 'Weekly', minutes: 10080, usedPercent: 5, observedAt: now, resetAt: now + 4 * 86400000 },
      ] },
    ];
    const value = summary('antigravity', snapshot, { mode: 'compact' }, 'Local', now);
    assert.equal(value.text, 'Antigravity · 20% 5h · 1h30m');
    assert.equal(value.tooltip, 'Antigravity 1/1 available · Gemini Models 5h: 90% left · resets in 2h · Gemini Models 7d: 95% left · resets in 4d · Claude & GPT 5h: 20% left · resets in 1h30m');
  } finally { controller.dispose(); }
});

test('a cancelled panel action cannot dispatch a queued Enabled write', async () => {
  let writes = 0;
  const { controller, snapshot } = await setup(async request => { if (request.operation === 'toggle') writes++; return good(); });
  const abort = new AbortController(); abort.abort();
  await assert.rejects(controller.toggle({ ...target(snapshot), disabled: true }, abort.signal), /cancelled/);
  assert.equal(writes, 0);
  controller.dispose();
});

test('a subsequent transport failure invalidates current availability immediately', async () => {
  let fail = false;
  const { controller } = await setup(async () => { if (fail) throw new Error('secret transport diagnostics'); return good(); });
  fail = true; await controller.refresh();
  const snapshot = controller.view().snapshot!;
  assert.equal(snapshot.fresh, false);
  assert.equal(snapshot.accounts.length, 1);
  assert.ok(!JSON.stringify(snapshot).includes('secret transport diagnostics'));
  controller.dispose();
});

test('a dispatched write remains bound to the original host after selection changes', async () => {
  let release!: () => void; let started!: () => void;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  const calls: CollectorRequest[] = [];
  const { controller, snapshot } = await setup(async request => {
    calls.push(request);
    const result = good();
    if (request.operation === 'toggle') {
      started(); await new Promise<void>(resolve => { release = resolve; });
      result.accounts![0]!.disabled = true; result.mutation = 'confirmed';
    }
    return result;
  });
  const write = controller.toggle({ ...target(snapshot), disabled: true });
  await waiting;
  await controller.select('remote');
  release(); await write;
  const view = controller.view();
  assert.equal(view.snapshot!.profileId, 'remote');
  assert.equal(view.snapshot!.accounts[0]!.disabled, false);
  assert.equal(calls.find(c => c.operation === 'toggle')!.profile.id, 'local');
  controller.dispose();
});

test('renaming a rejected profile never retries the same rejected key', async () => {
  let calls = 0;
  const { controller } = await setup(async () => { calls++; return { authRejected: true, error: 'Rejected' }; });
  controller.replaceProfiles(profiles.map(profile => {
    const { revision, ...input } = profile;
    return parseProfiles(JSON.stringify([{ ...input, label: 'Renamed' }]))[0]!;
  }));
  await controller.refresh();
  assert.equal(calls, 1);
  controller.dispose();
});

test('new basic quota supersedes older matching rich data and preserves rich-only windows', () => {
  const value = structuredClone(account) as Account;
  value.windows = [{ id: 'primary_window', label: 'Primary', usedPercent: 90, resetAt: null, observedAt: 200 }];
  value.rich = { observedAt: 100, windows: [
    { id: 'primary_window', label: 'Primary Window', usedPercent: 20, resetAt: null, observedAt: 100 },
    { id: 'review', label: 'Code review', usedPercent: 2, resetAt: null, observedAt: 100 },
  ] };
  assert.equal(displayWindows(value)[0]!.usedPercent, 90);
  assert.equal(displayWindows(value).length, 2);
});

test('a queued old-host write stays cancelled after switching away and back', async () => {
  let release!: () => void; let started!: () => void;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  let slow = false; let writes = 0;
  const { controller, snapshot } = await setup(async request => {
    if (request.operation === 'toggle') writes++;
    if (slow && request.profile.id === 'local' && request.operation === 'read') {
      slow = false; started(); await new Promise<void>(resolve => { release = resolve; });
    }
    return good();
  });
  slow = true;
  const read = controller.refresh(); await waiting;
  const write = controller.toggle({ ...target(snapshot), disabled: true });
  await controller.select('remote');
  const back = controller.select('local');
  const rejected = assert.rejects(write, /cancelled/);
  release(); await read; await back; await rejected;
  assert.equal(writes, 0);
  controller.dispose();
});

test('rich, polling and Enabled all share one bounded host queue', async () => {
  let running = 0; let peak = 0; let release!: () => void; let started!: () => void;
  let blockRich = false;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  const operations: string[] = [];
  const { controller, snapshot } = await setup(async request => {
    operations.push(request.operation); running++; peak = Math.max(peak, running);
    if (blockRich && request.operation === 'rich') { blockRich = false; started(); await new Promise<void>(resolve => { release = resolve; }); }
    const result = good();
    if (request.operation === 'toggle') { result.accounts![0]!.disabled = true; result.mutation = 'confirmed'; }
    running--; return result;
  });
  blockRich = true;
  const rich = controller.details(target(snapshot)); await waiting;
  const read = controller.refresh();
  const burst = Array.from({ length: 10 }, () => controller.details(target(snapshot)));
  const burstResult = Promise.allSettled(burst);
  release(); await rich; await read;
  const rejected = await burstResult;
  assert.ok(rejected.some(result => result.status === 'rejected' && /queue is full/.test(String(result.reason))));
  await controller.toggle({ ...target(controller.view().snapshot!), disabled: true });
  assert.equal(peak, 1);
  assert.ok(['read', 'rich', 'toggle'].every(operation => operations.includes(operation)));
  controller.dispose();
});

 test('startup ignores obsolete pins while preserving host, mode and rejected pending journals without writes', async () => {
  const store = memory(); const profile = profiles[0]!;
  store.data.set('selectedHost', 'local');
  store.data.set('preferences', { mode: 'detailed', selected: { 'local:codex': 'blocked' } });
  store.data.set('connections', { [profile.revision]: { profile, rejected: true, pending: [{ key: account.key, identity: account.identity, disabled: true, phase: 'unconfirmed' }] } });
  const before = structuredClone(store.data); let calls = 0;
  const controller = new Controller(profiles, store, async () => { calls++; return good(); });
  try {
    await controller.initialize(); const view = controller.view();
    assert.deepEqual(view.preferences, { mode: 'detailed', includeLocal: false }); assert.equal(view.selectedHost, 'local');
    assert.equal(view.snapshot!.rejected, true); assert.equal(view.snapshot!.pending, 1);
    assert.deepEqual(store.data, before); assert.equal(calls, 0);
  } finally { controller.dispose(); }
});

test('refresh and details failures log their actual stage without leaking private exception text', async () => {
  const logs: string[] = []; let failure = false;
  const controller = new Controller(profiles, memory(), async request => {
    if (failure && request.operation === 'read') throw new Error('private token and host');
    if (failure) return { ...good(), rich: { windows: null, observedAt: Date.now() } } as unknown as CollectorResult;
    return good();
  }, (message: string) => logs.push(message));
  try {
    await controller.initialize(); await controller.select('local'); failure = true;
    await controller.details(target(controller.view().snapshot!));
    assert.match(logs[0]!, /operation=rich stage=rich reason=unexpected elapsedMs=\d+/);
    await controller.refresh();
    assert.match(logs[1]!, /operation=read stage=transport reason=unexpected elapsedMs=\d+/);
    assert.equal(controller.view().snapshot!.accounts.length, 1); assert.equal(controller.view().snapshot!.fresh, false);
    assert.doesNotMatch(logs.join(''), /private|token|host/);
  } finally { controller.dispose(); }
});

test('storage failures retain the auth rejection latch and distinguish apply from transport failures', async () => {
  const logs: string[] = []; const store = memory(); let reject = false;
  const controller = new Controller(profiles, { get: store.get, set: async (key, value) => {
    if (reject && key === 'connections') throw new Error('private storage path'); await store.set(key, value);
  } }, async () => reject ? { authRejected: true, error: 'Authentication failed' } : good(), message => logs.push(message));
  try {
    await controller.initialize(); await controller.select('local'); reject = true; await controller.refresh();
    assert.match(logs[0]!, /operation=read stage=apply reason=storage/);
    assert.equal(controller.view().snapshot!.rejected, true); assert.equal(controller.view().snapshot!.accounts.length, 1);
    const count = logs.length; await controller.refresh(); assert.equal(logs.length, count);
    assert.doesNotMatch(logs.join(''), /private|path/);
  } finally { controller.dispose(); }
});

test('journal reconciliation storage failure is distinguished and a broken logger cannot change stale fences', async () => {
  const store = memory(); const profile = profiles[0]!; let fail = false; const logs: string[] = [];
  store.data.set('connections', { [profile.revision]: { profile, rejected: false, pending: [{ key: account.key, identity: account.identity, disabled: false, phase: 'unconfirmed' }] } });
  const controller = new Controller(profiles, { get: store.get, set: async (key, value) => {
    if (fail && key === 'connections') throw new Error('private journal'); await store.set(key, value);
  } }, async () => { fail = true; return good(); }, message => { logs.push(message); throw new Error('logging offline'); });
  try {
    await controller.initialize(); await controller.select('local');
    assert.match(logs[0]!, /operation=read stage=reconcile reason=storage/);
    assert.equal(controller.view().snapshot!.fresh, false); assert.equal(controller.view().snapshot!.accounts.length, 1);
  } finally { controller.dispose(); }
});

test('cancelled old-host reads are logged without marking the newly selected host stale', async () => {
  const logs: string[] = []; let slow = false; let notify!: () => void;
  const ready = new Promise<void>(resolve => { notify = resolve; });
  const controller = new Controller(profiles, memory(), async (request, signal) => {
    if (slow && request.profile.id === 'local') {
      notify(); await new Promise<void>((_resolve, reject) => signal!.addEventListener('abort', () => reject(new OperationFailure('cancelled')), { once: true }));
    }
    return good();
  }, message => logs.push(message));
  try {
    await controller.initialize(); await controller.select('local'); slow = true;
    const pending = controller.refresh(); await ready; await controller.select('remote'); await pending;
    assert.match(logs[0]!, /operation=read stage=transport reason=cancelled/);
    assert.equal(controller.view().snapshot!.fresh, true); assert.equal(controller.view().snapshot!.profileId, 'remote');
    assert.doesNotMatch(logs.join(''), /private/);
  } finally { controller.dispose(); }
});

test('Remote Disabled Claude 31% can be enabled after a queued quota-only read without losing its credential target', async () => {
  let release!: () => void; let started!: () => void; let writes = 0;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const entry: Account = { ...structuredClone(account), provider: 'claude', email: 'demo@example.test', disabled: true, available: false, plan: 'Max 20x', windows: [{ label: 'Seven Day', usedPercent: 31, observedAt: Date.now(), resetAt: Date.now() + 259200000 }] };
  const { controller, snapshot } = await setup(async request => {
    if (request.operation === 'rich') { started(); await new Promise<void>(resolve => { release = resolve; }); }
    if (request.operation === 'toggle') { writes++; entry.disabled = request.disabled!; entry.available = !entry.disabled; }
    return { accounts: [structuredClone(entry)], observedAt: Date.now(), ...(request.operation === 'toggle' ? { mutation: 'confirmed' as const } : {}) };
  });
  try {
    const rich = controller.details(target(snapshot)); await ready;
    const write = controller.toggle({ ...target(snapshot), disabled: false });
    const result = Promise.all([rich, write]); release(); await result;
    assert.equal(writes, 1); assert.equal(controller.view().snapshot!.accounts[0]!.disabled, false);
    assert.equal(controller.view().snapshot!.pending, 0);
  } finally { controller.dispose(); }
});

test('initial and rich loading are published before completion while previous accounts remain visible', async () => {
  let release!: () => void; let started!: () => void;
  const controller = new Controller(profiles, memory(), async request => {
    if (request.operation !== 'quota-batch') { started(); await new Promise<void>(resolve => { release = resolve; }); }
    return good();
  });
  try {
    await controller.initialize();
    let ready = new Promise<void>(resolve => { started = resolve; });
    const selection = controller.select('local'); await ready;
    assert.equal(controller.view().snapshot!.readState, 'loading'); release(); await selection;
    assert.equal(controller.view().snapshot!.readState, 'settled');
    ready = new Promise<void>(resolve => { started = resolve; });
    const rich = controller.details(target(controller.view().snapshot!)); await ready;
    assert.deepEqual(controller.view().snapshot!.loadingDetails, [account.key]);
    assert.equal(controller.view().snapshot!.accounts.length, 1); release(); await rich;
    assert.deepEqual(controller.view().snapshot!.loadingDetails, []);
  } finally { controller.dispose(); }
});

test('host switch or identity replacement invalidates queued targets while quota refreshes stay actionable', async () => {
  let writes = 0; let current = structuredClone(account) as Account;
  const { controller, snapshot } = await setup(async request => { if (request.operation === 'toggle') writes++; return { accounts: [structuredClone(current)], observedAt: Date.now() }; });
  try {
    const original = target(snapshot);
    current.windows = [{ label: 'Weekly', usedPercent: 31, observedAt: Date.now(), resetAt: null }]; current.plan = 'Max 20x';
    await controller.refresh();
    await controller.toggle({ ...original, disabled: true });
    assert.equal(writes, 1);
    const beforeSwitch = target(controller.view().snapshot!);
    await controller.select('remote');
    await assert.rejects(controller.toggle({ ...beforeSwitch, disabled: true }), /Selected host changed/);
    assert.equal(writes, 1);
  } finally { controller.dispose(); }
});

test('rich loading counts overlapping queued reads and clears after cancellation', async () => {
  let release!: () => void; let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; }); let richCalls = 0;
  const { controller, snapshot } = await setup(async request => {
    if (request.operation === 'rich' && ++richCalls === 1) { started(); await new Promise<void>(resolve => { release = resolve; }); }
    return good();
  });
  try {
    const first = controller.details(target(snapshot)); await ready;
    const abort = new AbortController(); const second = controller.details(target(snapshot), abort.signal);
    const rejected = assert.rejects(second, /cancelled/); abort.abort(); release(); await first; await rejected;
    assert.deepEqual(controller.view().snapshot!.loadingDetails, []);
  } finally { controller.dispose(); }
});

test('queued duplicate rich reads respect the first response cache and retain newly loaded quota', async () => {
  let release!: () => void; let started!: () => void; let calls = 0;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const { controller, snapshot } = await setup(async request => {
    if (request.operation !== 'rich') return good();
    calls++; if (calls === 1) { started(); await new Promise<void>(resolve => { release = resolve; }); }
    return { ...good(), rich: { windows: calls === 1 ? [{ label: 'Weekly', usedPercent: 31, observedAt: Date.now(), resetAt: null }] : [], observedAt: Date.now(), retryAt: Date.now() + 600000 } };
  });
  try {
    const first = controller.details(target(snapshot)); await ready;
    const second = controller.details(target(snapshot)); release(); await Promise.all([first, second]);
    assert.equal(calls, 1); assert.equal(controller.view().snapshot!.accounts[0]!.rich!.windows[0]!.usedPercent, 31);
    assert.deepEqual(controller.view().snapshot!.loadingDetails, []);
  } finally { controller.dispose(); }
});

test('uncertain mutation verification cannot coalesce onto a pre-write background read', async () => {
  let releaseRead!: () => void; let releaseWrite!: () => void; let startRead!: () => void; let startWrite!: () => void;
  const readReady = new Promise<void>(resolve => { startRead = resolve; }); const writeReady = new Promise<void>(resolve => { startWrite = resolve; });
  let block = false; let disabled = false; const operations: string[] = [];
  const { controller, snapshot } = await setup(async request => {
    operations.push(request.operation);
    if (request.operation === 'read' && block) { block = false; startRead(); await new Promise<void>(resolve => { releaseRead = resolve; }); }
    if (request.operation === 'toggle') { startWrite(); await new Promise<void>(resolve => { releaseWrite = resolve; }); disabled = true; }
    const result = good(); result.accounts![0]!.disabled = disabled; result.accounts![0]!.available = !disabled;
    if (request.operation === 'toggle') result.mutation = 'confirmed'; return result;
  });
  let read: Promise<unknown> | undefined; let write: Promise<unknown> | undefined; let verification: Promise<unknown> | undefined;
  try {
    block = true; read = controller.refresh(); await readReady;
    write = controller.toggle({ ...target(snapshot), disabled: true });
    let verified = false;
    verification = controller.refresh(true).then(view => { verified = true; return view; });
    releaseRead(); await writeReady; await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(verified, false, 'a fresh pre-write read is not mutation verification');
    releaseWrite(); await Promise.all([read, write, verification]);
    assert.deepEqual(operations, ['read', 'quota-batch', 'read', 'toggle', 'read', 'quota-batch']);
    assert.equal(controller.view().snapshot!.accounts[0]!.disabled, true);
  } finally { releaseRead?.(); releaseWrite?.(); await Promise.allSettled([read, write, verification]); controller.dispose(); }
});

test('three-minute quota age is neutral while unknown times and failed updates remain honest', async () => {
  const { controller } = await setup();
  try {
    const now = Date.now(); const snapshot = controller.view().snapshot!;
    snapshot.accounts[0]!.windows = [{ label: 'Weekly', usedPercent: 31, observedAt: now - 180000, resetAt: now + 259200000 }];
    const value = summary('codex', snapshot, { mode: 'compact' }, 'Local', now);
    assert.doesNotMatch(value.text + value.tooltip, /stale/i);
    assert.equal(value.text, 'Codex · 69% · 3d');
    assert.match(value.tooltip, /69% left · resets in 3d · Updated 3m ago/);
    for (const observedAt of [null, now + 1]) {
      snapshot.accounts[0]!.windows[0]!.observedAt = observedAt;
      assert.match(summary('codex', snapshot, { mode: 'compact' }, 'Local', now).tooltip, /Update time unknown/);
    }
    snapshot.error = 'Host transport unavailable';
    assert.match(summary('codex', snapshot, { mode: 'compact' }, 'Local', now).tooltip, /Could not update usage/);
    assert.equal(isFresh(snapshot, now), false);
  } finally { controller.dispose(); }
});

test('queued Enabled rejects replaced credential identity before dispatch while allowing aged snapshots', async t => {
  const realNow = Date.now(); let now = realNow; const clock = t.mock.method(Date, 'now', () => now);
  try {
    for (const changed of [false, true]) {
      let release!: () => void; let started!: () => void; let block = false; let writes = 0;
      const ready = new Promise<void>(resolve => { started = resolve; });
      const { controller, snapshot } = await setup(async request => {
        if (request.operation === 'read' && block) { started(); await new Promise<void>(resolve => { release = resolve; }); }
        if (request.operation === 'toggle') writes++;
        const result = good(); result.observedAt = realNow;
        if (changed && block) result.accounts![0]!.identity = { name: 'replaced.json', authIndex: 'new' };
        return result;
      });
      try {
        now = realNow; block = true; const read = controller.refresh(); await ready;
        const write = controller.toggle({ ...target(snapshot), disabled: true });
        if (changed) {
          const refused = assert.rejects(write, /Credential identity changed/);
          release(); await read; await refused;
          assert.equal(writes, 0);
        } else {
          now += 120001; release(); await read; await write;
          assert.equal(writes, 1);
        }
      } finally { controller.dispose(); now = realNow; }
    }
  } finally { clock.mock.restore(); }
});

test('in-flight toggle intent stays separate from authoritative Enabled and clears after completion', async () => {
  let release!: () => void; let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const { controller, snapshot } = await setup(async request => {
    if (request.operation !== 'toggle') return good();
    started(); await new Promise<void>(resolve => { release = resolve; });
    const result = good(); result.accounts![0]!.identity = { name: 'replacement.json', authIndex: 'other' }; result.mutation = 'unconfirmed'; return result;
  });
  try {
    const saving = controller.toggle({ ...target(snapshot), disabled: true }); await ready;
    let entry = controller.view().snapshot!.accounts[0]!;
    assert.equal(entry.disabled, false); assert.equal(entry.mutationDisabled, true);
    release(); await saving; entry = controller.view().snapshot!.accounts[0]!;
    assert.equal(entry.mutation, undefined); assert.equal(entry.mutationDisabled, undefined);
    assert.equal(controller.view().snapshot!.pending, 0);
  } finally { release?.(); controller.dispose(); }
});

test('confirmed unapplied Enabled preserves fresh credentials and permits a deliberate retry', async () => {
  let writes = 0;
  const { controller, snapshot } = await setup(async request => { if (request.operation === 'toggle') { writes++; return { ...good(), mutation: 'not_applied' }; } return good(); });
  try {
    const result = await controller.toggle({ ...target(snapshot), disabled: true });
    assert.equal(result.snapshot!.fresh, true); assert.equal(result.snapshot!.error, undefined);
    assert.match(result.snapshot!.accounts[0]!.mutationError!, /Could not change Enabled/);
    await controller.toggle({ ...target(result.snapshot!), disabled: true }); assert.equal(writes, 2);
  } finally { controller.dispose(); }
});

test('uncertain writes report inline error without locking switches or renewing old observedAt', async t => {
  const start = Date.now(); let now = start; const clock = t.mock.method(Date, 'now', () => now);
  try {
    for (const outcome of ['unconfirmed', 'lost'] as const) {
      now = start; let writes = 0;
      const second = { ...structuredClone(account), key: 'entry-b', identity: { name: 'b.json', authIndex: 'b' } };
      const { controller, snapshot } = await setup(async request => {
        const result = { accounts: [structuredClone(account), structuredClone(second)], observedAt: now } as CollectorResult;
        if (request.operation === 'toggle') {
          writes++;
          if (request.identity!.authIndex === 'a') { if (outcome === 'lost') throw new Error('lost acknowledgement'); result.mutation = 'unconfirmed'; }
          else { result.mutation = 'confirmed'; result.accounts![1]!.disabled = true; }
        }
        return result;
      });
      try {
        now += 60000; const uncertain = await controller.toggle({ ...target(snapshot), disabled: true });
        assert.equal(uncertain.snapshot!.fresh, true); assert.equal(uncertain.snapshot!.error, undefined);
        assert.equal(uncertain.snapshot!.observedAt, start, 'uncertainty cannot renew old credentials');
        assert.match(uncertain.snapshot!.accounts[0]!.mutationError!, /Could not confirm Enabled/);
        const other = { ...target(uncertain.snapshot!), key: second.key, disabled: true };
        await controller.toggle(other); assert.equal(writes, 2);
        now += 120001;
        await controller.toggle({ ...target(controller.view().snapshot!), key: second.key, disabled: false });
        assert.equal(writes, 3);
      } finally { controller.dispose(); }
    }
  } finally { clock.mock.restore(); }
});

test('unavailable quota status stays N/A while account loading and zero remain distinct', async () => {
  const { controller } = await setup();
  try {
    const now = Date.now(); const snapshot = controller.view().snapshot!;
    snapshot.observedAt = now; snapshot.accounts[0]!.windows = [];
    for (const readState of ['loading', 'settled'] as const) {
      snapshot.readState = readState;
      const value = summary('codex', snapshot, { mode: 'compact' }, 'Fixture', now);
      assert.equal(value.text, 'Codex 1/1 · N/A'); assert.match(value.tooltip, / · N\/A$/);
    }
    snapshot.accounts[0]!.windows = [{ id: '7d', label: 'Weekly', minutes: 10080, usedPercent: 0, resetAt: null, observedAt: now }];
    assert.equal(summary('codex', snapshot, { mode: 'compact' }, 'Fixture', now).text, 'Codex · 100% 7d');
    snapshot.observedAt = null; snapshot.readState = 'loading';
    assert.equal(summary('codex', snapshot, { mode: 'compact' }, 'Fixture', now).text, 'Codex · Checking…');
  } finally { controller.dispose(); }
});

test('Direct credential refresh retrieves every quota once and reuses the rich cache', async () => {
  const directProfiles = parseProfiles(JSON.stringify([{ id: 'remote', label: 'Remote', transport: 'direct', baseUrl: 'https://cpa.example.test' }]));
  const calls: string[] = [];
  const transport = async (request: CollectorRequest): Promise<CollectorResult> => {
    calls.push(request.operation);
    if (request.operation === 'quota-batch') return {
      accounts: [structuredClone(account)], observedAt: Date.now(),
      quotaObservations: [{ identity: structuredClone(account.identity), rich: { windows: [{ id: 'weekly', label: 'Weekly', minutes: 10080, usedPercent: 27, resetAt: Date.now() + 86400000, observedAt: Date.now() }], observedAt: Date.now() } }],
    };
    return good();
  };
  const controller = new Controller(directProfiles, memory(), transport);
  await controller.initialize();
  try {
    await controller.select('remote');
    assert.deepEqual(calls, ['read', 'quota-batch']);
    assert.equal(controller.view().snapshot!.accounts[0]!.rich!.windows[0]!.usedPercent, 27);
    await controller.refresh();
    assert.deepEqual(calls, ['read', 'quota-batch', 'read']);
    assert.equal(controller.view().snapshot!.accounts[0]!.rich!.windows[0]!.usedPercent, 27);
  } finally { controller.dispose(); }
});

test('manual ordered refresh bypasses 5-minute quota cache and batch skips disabled accounts', async () => {
  const directProfiles = parseProfiles(JSON.stringify([{ id: 'remote', label: 'Remote', transport: 'direct', baseUrl: 'https://cpa.example.test' }]));
  const disabledAccount: Account = { ...structuredClone(account), key: 'entry-off', identity: { name: 'off.json', authIndex: 'off' }, disabled: true, available: false };
  const batchIdentities: string[][] = [];
  let percent = 20;
  const transport = async (request: CollectorRequest): Promise<CollectorResult> => {
    if (request.operation === 'quota-batch') {
      batchIdentities.push((request.identities ?? []).map(i => i.authIndex!));
      return {
        accounts: [structuredClone(account), structuredClone(disabledAccount)], observedAt: Date.now(),
        quotaObservations: [{ identity: structuredClone(account.identity), rich: { windows: [{ id: 'weekly', label: 'Weekly', minutes: 10080, usedPercent: percent, resetAt: Date.now() + 86400000, observedAt: Date.now() }], observedAt: Date.now() } }],
      };
    }
    return { accounts: [structuredClone(account), structuredClone(disabledAccount)], observedAt: Date.now() };
  };
  const controller = new Controller(directProfiles, memory(), transport);
  await controller.initialize();
  try {
    await controller.select('remote');
    assert.deepEqual(batchIdentities, [['a']]);
    percent = 45;
    // Idle refresh uses 3-minute cache.
    await controller.refresh(false, false);
    assert.equal(batchIdentities.length, 1);
    // Active refresh bypasses 3-minute cache for live panel updates.
    await controller.refresh(false, true);
    assert.equal(batchIdentities.length, 2);
    assert.equal(controller.view().snapshot!.accounts[0]!.rich!.windows[0]!.usedPercent, 45);
    // Manual ordered refresh bypasses cache too.
    percent = 52;
    await controller.refresh(true);
    assert.deepEqual(batchIdentities, [['a'], ['a'], ['a']]);
    assert.equal(controller.view().snapshot!.accounts[0]!.rich!.windows[0]!.usedPercent, 52);
  } finally { controller.dispose(); }
});

test('retryAt only defers background refresh without blocking manual actions or per-account errors', async () => {
  const calls: string[] = [];
  let failHostWithRetryAt = false;
  let disabled = false;
  const controller = new Controller(profiles, memory(), async request => {
    calls.push(request.operation);
    if (request.operation === 'read' && failHostWithRetryAt) {
      return { error: 'Rate limit exceeded', retryAt: Date.now() + 120000 };
    }
    if (request.operation === 'toggle') {
      disabled = request.disabled!;
      return { accounts: [{ ...structuredClone(account), disabled, available: !disabled }], observedAt: Date.now(), mutation: 'confirmed' };
    }
    if (request.operation === 'rich') {
      return {
        accounts: [{ ...structuredClone(account), disabled, available: !disabled }], observedAt: Date.now(),
        rich: { windows: [{ id: 'weekly', label: 'Weekly', minutes: 10080, usedPercent: 33, resetAt: Date.now() + 86400000, observedAt: Date.now() }], observedAt: Date.now(), retryAt: Date.now() + 120000 },
      };
    }
    return { accounts: [{ ...structuredClone(account), disabled, available: !disabled }], observedAt: Date.now() };
  });
  await controller.initialize();
  try {
    await controller.select('local');
    await controller.details(target(controller.view().snapshot!));
    // Forced details bypasses cached per-account retryAt.
    await controller.details(target(controller.view().snapshot!), undefined, true);
    assert.equal(calls.filter(c => c === 'rich').length, 2);

    // Host-level Retry-After defers background refresh(), but never blocks toggle() or manual refresh(true).
    failHostWithRetryAt = true;
    await controller.refresh();
    const afterHostLimit = calls.length;
    await controller.refresh(false);
    assert.equal(calls.length, afterHostLimit);

    failHostWithRetryAt = false;
    await controller.toggle({ ...target(controller.view().snapshot!), disabled: true });
    assert.equal(controller.view().snapshot!.accounts[0]!.disabled, true);
    await controller.refresh(true);
    assert.equal(controller.view().snapshot!.error, undefined);
  } finally { controller.dispose(); }
});

test('details preserves prior quota windows and isolates rich-stage failure to the account', async () => {
  let broken = false;
  const controller = new Controller(profiles, memory(), async request => {
    if (request.operation === 'rich' && broken) {
      return { ...good(), rich: { windows: null, observedAt: Date.now() } } as unknown as CollectorResult;
    }
    if (request.operation === 'rich') {
      return { ...good(), rich: { windows: [{ label: 'Weekly', usedPercent: 18, observedAt: Date.now(), resetAt: null }], observedAt: Date.now() } };
    }
    return good();
  });
  await controller.initialize();
  try {
    await controller.select('local');
    await controller.details(target(controller.view().snapshot!));
    broken = true;
    await controller.details(target(controller.view().snapshot!), undefined, true);
    const snap = controller.view().snapshot!;
    assert.equal(snap.error, undefined);
    assert.equal(snap.accounts[0]!.rich!.windows[0]!.usedPercent, 18);
    assert.ok(snap.accounts[0]!.rich!.error);
  } finally { controller.dispose(); }
});

test('includeLocal defaults off and overlays Local read-only accounts onto Direct hosts without coupling errors', async () => {
  const directProfiles = parseProfiles(JSON.stringify([
    { id: 'local', label: 'Local', transport: 'local' },
    { id: 'remote', label: 'Remote CPA', transport: 'direct', baseUrl: 'https://cpa.example.test' },
  ]));
  let failLocal = false;
  const controller = new Controller(directProfiles, memory(), async request => {
    if (request.profile.transport === 'local') {
      if (failLocal) return { error: 'Orca CLI unavailable' };
      return {
        accounts: [{ ...structuredClone(account), key: 'local-1', email: 'local@example.test' }],
        observedAt: Date.now(),
      };
    }
    return {
      accounts: [{ ...structuredClone(account), key: 'remote-1', email: 'remote@example.test' }],
      observedAt: Date.now(),
    };
  });
  await controller.initialize();
  try {
    await controller.select('remote');
    assert.equal(controller.view().preferences.includeLocal, false);
    assert.deepEqual(controller.view().snapshot!.accounts.map(a => a.email), ['remote@example.test']);

    const merged = await controller.setIncludeLocal(true);
    assert.equal(merged.preferences.includeLocal, true);
    assert.deepEqual(merged.snapshot!.accounts.map(a => a.email), ['remote@example.test', 'local@example.test']);
    const overlaid = merged.snapshot!.accounts[1]!;
    assert.equal(overlaid.key, 'local:local-1');
    assert.equal(overlaid.readOnly, true);
    assert.equal(overlaid.sourceLabel, 'Local');
    await assert.rejects(controller.toggle({ ...target(merged.snapshot!), key: overlaid.key, disabled: true }));

    // Selecting Local itself does not duplicate accounts.
    const selfLocal = await controller.select('local');
    assert.deepEqual(selfLocal.snapshot!.accounts.map(a => a.email), ['local@example.test']);

    // Local failure on a Direct host surfaces localWarning without breaking primary CPA freshness/error.
    failLocal = true;
    const remoteWithLocalErr = await controller.select('remote');
    assert.equal(remoteWithLocalErr.snapshot!.fresh, true);
    assert.equal(remoteWithLocalErr.snapshot!.error, undefined);
    assert.equal(remoteWithLocalErr.snapshot!.localWarning, 'Orca CLI unavailable');
  } finally { controller.dispose(); }
});

test('persists snapshots and rich quotas across restart while keeping 3-minute cache intact', async () => {
  const directProfiles = parseProfiles(JSON.stringify([{ id: 'remote', label: 'Remote', transport: 'direct', baseUrl: 'https://cpa.example.test' }]));
  const store = memory();
  let batchCalls = 0;
  const now = Date.now();
  const makeTransport = () => async (request: CollectorRequest): Promise<CollectorResult> => {
    if (request.operation === 'quota-batch') {
      batchCalls++;
      return {
        accounts: [structuredClone(account)],
        observedAt: now,
        quotaObservations: [{ identity: structuredClone(account.identity), rich: { windows: [{ id: 'weekly', label: 'Weekly', minutes: 10080, usedPercent: 33, resetAt: now + 86400_000, observedAt: now }], observedAt: now } }],
      };
    }
    return { accounts: [structuredClone(account)], observedAt: now };
  };

  const first = new Controller(directProfiles, store, makeTransport());
  await first.initialize();
  await first.select('remote');
  assert.equal(batchCalls, 1);
  assert.equal(first.view().snapshot!.accounts[0]!.rich!.windows[0]!.usedPercent, 33);
  first.dispose();

  // Wait for store writes then restart cleanly into a fresh Controller.
  await new Promise(resolve => setTimeout(resolve, 10));
  const second = new Controller(directProfiles, store, makeTransport());
  await second.initialize();
  try {
    const restored = second.view().snapshot!;
    assert.equal(restored.accounts.length, 1);
    assert.equal(restored.observedAt, now);
    assert.equal(restored.accounts[0]!.rich!.windows[0]!.usedPercent, 33);

    // Idle/foreground refresh within 3 minutes reuses persisted rich cache without extra quota-batch calls.
    await second.refresh(false, false);
    assert.equal(batchCalls, 1);
    // Explicit forced refresh still runs quota-batch.
    await second.refresh(true);
    assert.equal(batchCalls, 2);
  } finally { second.dispose(); }
});

test('refreshAccounts probes only targeted Direct credentials, handles local overlay, and rejects wrong host', async () => {
  const mixedProfiles = parseProfiles(JSON.stringify([
    { id: 'local', label: 'Local', transport: 'local' },
    { id: 'remote', label: 'Remote CPA', transport: 'direct', baseUrl: 'https://cpa.example.test' },
  ]));
  const secondDirect: Account = { ...structuredClone(account), key: 'entry-b', identity: { name: 'b.json', authIndex: 'b' }, email: 'b@example.test' };
  const batchCalls: string[][] = [];
  let localReads = 0;
  const controller = new Controller(mixedProfiles, memory(), async request => {
    if (request.profile.transport === 'local') {
      localReads++;
      return { accounts: [{ ...structuredClone(account), key: 'local-1', email: 'local@example.test' }], observedAt: Date.now() };
    }
    if (request.operation === 'quota-batch') {
      batchCalls.push((request.identities ?? []).map(i => i.authIndex!));
      return {
        accounts: [structuredClone(account), structuredClone(secondDirect)],
        observedAt: Date.now(),
        quotaObservations: (request.identities ?? []).map(identity => ({
          identity,
          rich: { windows: [{ id: 'five_hour', label: '5 hours', minutes: 300, usedPercent: 15, resetAt: Date.now() + 7200_000, observedAt: Date.now() }], observedAt: Date.now() },
        })),
      };
    }
    return { accounts: [structuredClone(account), structuredClone(secondDirect)], observedAt: Date.now() };
  });
  await controller.initialize();
  try {
    await controller.select('remote');
    batchCalls.length = 0;
    const snap = controller.view().snapshot!;
    await controller.refreshAccounts({ profileId: snap.profileId, revision: snap.revision, keys: ['entry-b'] });
    assert.deepEqual(batchCalls, [['b']]);

    await controller.refreshAccounts({ profileId: snap.profileId, revision: snap.revision, keys: ['local:local-1'] });
    assert.equal(batchCalls.length, 1);
    assert.equal(localReads, 1);

    await assert.rejects(controller.refreshAccounts({ profileId: 'local', revision: snap.revision, keys: ['entry-b'] }), /Selected host changed/);
  } finally { controller.dispose(); }
});

test('redeemResetCredit invokes Direct redeem, refreshes cached quota, and rejects non-direct or non-codex targets', async () => {
  const mixedProfiles = parseProfiles(JSON.stringify([
    { id: 'local', label: 'Local', transport: 'local' },
    { id: 'remote', label: 'Remote CPA', transport: 'direct', baseUrl: 'https://cpa.example.test' },
  ]));
  const codexAcc: Account = { ...structuredClone(account), key: 'codex-1', provider: 'codex', identity: { name: 'codex.json', authIndex: 'codex-1' } };
  const claudeAcc: Account = { ...structuredClone(account), key: 'claude-1', provider: 'claude', identity: { name: 'claude.json', authIndex: 'claude-1' } };
  const ops: Array<{ op: string; creditId?: string }> = [];
  const controller = new Controller(mixedProfiles, memory(), async request => {
    ops.push({ op: request.operation, creditId: request.creditId });
    if (request.profile.transport === 'local') return { accounts: [structuredClone(codexAcc)], observedAt: Date.now() };
    if (request.operation === 'redeem') {
      return {
        accounts: [structuredClone(codexAcc), structuredClone(claudeAcc)],
        observedAt: Date.now(),
        redeemOutcome: 'reset',
        rich: {
          windows: [{ id: 'five_hour', label: '5 hours', minutes: 300, usedPercent: 0, resetAt: Date.now() + 18_000_000, observedAt: Date.now() }],
          observedAt: Date.now(),
          resetEntitlements: { available: 0, applicable: 0, expiresAt: [], nextCreditId: null },
        },
      };
    }
    return { accounts: [structuredClone(codexAcc), structuredClone(claudeAcc)], observedAt: Date.now() };
  });
  await controller.initialize();
  try {
    await controller.select('remote');
    const remoteSnap = controller.view().snapshot!;
    const view = await controller.redeemResetCredit({
      profileId: remoteSnap.profileId,
      revision: remoteSnap.revision,
      snapshotId: remoteSnap.snapshotId,
      key: 'codex-1',
      creditId: 'reset-1',
    });
    assert.equal(view.redeemOutcome, 'reset');
    assert.equal(view.snapshot?.accounts.find(a => a.key === 'codex-1')?.rich?.windows[0]?.usedPercent, 0);
    assert.ok(ops.some(entry => entry.op === 'redeem' && entry.creditId === 'reset-1'));

    await assert.rejects(
      controller.redeemResetCredit({ profileId: remoteSnap.profileId, revision: remoteSnap.revision, snapshotId: remoteSnap.snapshotId, key: 'claude-1', creditId: 'reset-1' }),
      /Codex credentials/,
    );
    await assert.rejects(
      controller.redeemResetCredit({ profileId: remoteSnap.profileId, revision: remoteSnap.revision, snapshotId: remoteSnap.snapshotId, key: 'codex-1', creditId: '' }),
      /No available reset credit/,
    );

    await controller.select('local');
    const localSnap = controller.view().snapshot!;
    await assert.rejects(
      controller.redeemResetCredit({ profileId: localSnap.profileId, revision: localSnap.revision, snapshotId: localSnap.snapshotId, key: 'codex-1', creditId: 'reset-1' }),
      /Direct CPA credentials/,
    );
  } finally { controller.dispose(); }
});
