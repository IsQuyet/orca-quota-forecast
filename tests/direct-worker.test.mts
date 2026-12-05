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

test('Direct configuration stores the management key only in Orca secrets and tests v8 over HTTPS', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), 'https://cpa.example.test/v8/management/credentials');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer management-key-fixture');
    assert.equal(init?.redirect, 'manual');
    return fixtureResponse();
  });
  await withWorker(async (worker, host) => {
    const result = await worker.request('usage.configureDirect', {
      id: 'remote-cpa', label: 'Remote CPA', baseUrl: 'https://cpa.example.test', apiKey: 'management-key-fixture',
    }) as { saved: boolean; connected: boolean; accountCount: number };
    assert.deepEqual(result, { saved: true, connected: true, accountCount: 1, message: 'CPA connection succeeded.' });
    const data = host.data();
    assert.equal(Object.keys(data.secrets).length, 1);
    assert.ok(Object.values(data.secrets).includes('management-key-fixture'));
    assert.doesNotMatch(JSON.stringify(data.settings), /management-key-fixture/);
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
