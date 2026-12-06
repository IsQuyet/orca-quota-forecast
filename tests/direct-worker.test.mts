import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mockHost, mountWorker } from 'orca/testing';
import type { TestWorker } from 'orca/testing';
import * as workerModule from '../src/worker.ts';

const fixtureResponse = () => new Response(JSON.stringify({ files: [{ id: 'account', auth_index: 'auth-1', name: 'account.json', provider: 'codex', status: 'ready', disabled: false }] }), {
  status: 200, headers: { 'Content-Type': 'application/json' },
});

async function withWorker(action: (worker: TestWorker, host: ReturnType<typeof mockHost>) => Promise<void>, protection: 'os-keyring' | 'unavailable' = 'os-keyring') {
  const host = mockHost({
    capabilities: ['storage:own', 'settings:own', 'secrets:own'],
    settings: { profiles: JSON.stringify([{ id: 'existing', label: 'Existing', transport: 'direct', baseUrl: 'https://existing.example.test' }]) },
    results: { 'secrets.protection': { status: protection } },
  });
  const worker = await mountWorker(workerModule, { host });
  try { await action(worker, host); }
  finally { await worker.deactivate(); }
}

test('Direct configuration defaults to the local CPA address and generates an editable profile name and UUID', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), 'http://127.0.0.1:8317/v8/management/credentials');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer management-key-fixture');
    assert.equal(init?.redirect, 'manual');
    return fixtureResponse();
  });
  await withWorker(async (worker, host) => {
    const result = await worker.request('usage.configureDirect', {
      id: '', label: '', baseUrl: '', apiKey: 'management-key-fixture',
    }) as { saved: boolean; connected: boolean; id: string; label: string; accountCount: number };
    assert.equal(result.saved, true); assert.equal(result.connected, true); assert.equal(result.label, 'CPA 127.0.0.1:8317');
    assert.match(result.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(result.accountCount, 1);
    const data = host.data();
    assert.equal(Object.keys(data.secrets).length, 1);
    assert.ok(Object.values(data.secrets).includes('management-key-fixture'));
    assert.doesNotMatch(JSON.stringify(data.settings), /management-key-fixture/);
    const profiles = JSON.parse(String(data.settings.profiles)) as { id: string; label: string; baseUrl: string }[];
    const saved = profiles.find(profile => profile.id === result.id);
    assert.deepEqual(saved, { id: result.id, label: result.label, transport: 'direct', baseUrl: 'http://127.0.0.1:8317' });
    assert.equal(fetch.mock.callCount(), 1);
  });
});

test('changing the service address never reuses the former endpoint key', async t => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => { requests++; return fixtureResponse(); });
  await withWorker(async (worker, host) => {
    await worker.request('usage.configureDirect', { id: 'remote-cpa', label: 'Remote CPA', baseUrl: 'https://first.example.test', apiKey: 'first-key' });
    await assert.rejects(worker.request('usage.configureDirect', { id: 'remote-cpa', label: 'Remote CPA', baseUrl: 'https://second.example.test', apiKey: '' }), /Management API key/);
    const saved = JSON.parse(String(host.data().settings.profiles)) as { id: string; baseUrl: string }[];
    assert.equal(saved.find(profile => profile.id === 'remote-cpa')?.baseUrl, 'https://first.example.test');
    assert.equal(requests, 1);
  });
});

test('unavailable secret protection fails closed before saving a CPA profile', async () => {
  await withWorker(async (worker, host) => {
    await assert.rejects(worker.request('usage.configureDirect', { id: 'remote-cpa', label: 'Remote CPA', baseUrl: 'https://cpa.example.test', apiKey: 'key' }), /secure secret storage is unavailable/i);
    assert.deepEqual(host.data().secrets, {});
    const profiles = JSON.parse(String(host.data().settings.profiles)) as { id: string }[];
    assert.deepEqual(profiles.map(profile => profile.id), ['existing']);
  }, 'unavailable');
});

test('usage.testDirect verifies connection without saving and saveOnly persists without testing', async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return fixtureResponse();
  });
  await withWorker(async (worker, host) => {
    const tested = await worker.request('usage.testDirect', {
      id: 'unsaved-id', label: 'Temp', baseUrl: 'https://test.example.test', apiKey: 'temp-key',
    }) as { connected: boolean; accountCount: number };
    assert.equal(tested.connected, true);
    assert.equal(tested.accountCount, 1);
    assert.equal(calls.length, 1);
    const profilesAfterTest = JSON.parse(String(host.data().settings.profiles)) as { id: string }[];
    assert.equal(profilesAfterTest.some(p => p.id === 'unsaved-id'), false);

    const saved = await worker.request('usage.configureDirect', {
      id: 'saved-only', label: 'Saved Only', baseUrl: 'https://saved.example.test', apiKey: 'saved-key', saveOnly: true,
    }) as { saved: boolean; id: string };
    assert.equal(saved.saved, true);
    assert.equal(calls.length, 1);
    const profilesAfterSave = JSON.parse(String(host.data().settings.profiles)) as { id: string }[];
    assert.equal(profilesAfterSave.some(p => p.id === 'saved-only'), true);
  });
});
