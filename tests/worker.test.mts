import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile, rm, cp, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mountWorker, mockHost, type TestWorker } from 'orca/testing';
import * as workerModule from '../src/worker.ts';
import { parseProfiles } from '../src/profiles.ts';
import { directSecretKey } from '../src/cpa/profile.ts';
import type { View } from '../src/types.ts';
import type { JsonValue } from 'orca/host';
import { strictJson } from './strict-json.ts';

async function withOpenCommand(t: TestContext, outcome: { error?: Error; stdout: string }, action: (worker: TestWorker, host: ReturnType<typeof mockHost>) => Promise<void>, pluginKey = 'local.cliproxy-usage', candidates?: unknown[], responses: { list?: string; opens?: number; capabilities?: readonly string[] } = {}) {
  let opens = 0;
  const run = t.mock.method(childProcess, 'execFile', ((...args: any[]) => {
    const expectedCli = fileURLToPath(import.meta.url);
    assert.equal(args[0], expectedCli);
    assert.equal(args[2].timeout, 10000);
    assert.equal(args[2].maxBuffer, 65536);
    let stdout: string; let error: Error | null = null;
    if (args[1][1] === 'list') {
      assert.deepEqual(args[1], ['plugin', 'list', '--environment', 'local', '--json']);
      stdout = responses.list ?? JSON.stringify({ ok: true, result: { plugins: candidates ?? [{ pluginKey }] } });
    } else {
      assert.deepEqual(args[1], ['plugin', 'open', pluginKey, '--panel', 'usage', '--environment', 'local', '--json']);
      opens++; stdout = outcome.stdout; error = outcome.error ?? null;
    }
    queueMicrotask(() => args[3](error, stdout, 'private stderr must not be logged'));
    return {};
  }) as typeof childProcess.execFile);
  syncBuiltinESMExports();
  let worker: TestWorker | undefined;
  try {
    const host = mockHost({ capabilities: responses.capabilities ?? ['storage:own', 'settings:own'], settings: { profiles: '[]', orcaPath: fileURLToPath(import.meta.url) } });
    worker = await mountWorker(workerModule, { host });
    await action(worker, host); if (responses.opens !== undefined) assert.equal(opens, responses.opens);
  } finally {
    await worker?.deactivate(); run.mock.restore(); syncBuiltinESMExports();
  }
}

test('status and palette command rejects a CLI JSON refusal instead of reporting opened', async t => {
  for (const stdout of ['{"ok":false,"error":{"code":"unavailable","message":"private response must not be logged"}}', '', '{not JSON}',
    '{"ok":true,"result":{"kind":"panel","pluginKey":"another-plugin","panelId":"usage"}}']) {
    await withOpenCommand(t, { stdout }, async worker => {
      await assert.rejects(worker.command('usage.open'), /Could not open CLIProxy Usage panel/);
      assert.ok(worker.logs.includes('CLIProxy Usage open: failed stage=response operation=open'));
      assert.ok(!worker.logs.join(' ').includes('private'));
    });
  }
});

test('CLI refusal code is logged without copying its message and gives a workspace hint', async t => {
  for (const [cliCode, message, expectedLogDetail] of [
    ['no_workspace', 'Workspace missing at C:\\private\\project', 'Workspace missing at [path]'],
    ['invalid_argument', 'Orca shows plugin panels and editors beside an open workspace, and none is showing or could be selected.', 'Orca shows plugin panels and editors beside an open workspace, and none is showing or could be selected.'],
  ] as const) {
    await withOpenCommand(t, {
      error: Object.assign(new Error('private cli details'), { code: 1 }),
      stdout: JSON.stringify({ ok: false, error: { code: cliCode, message } }),
    }, async worker => {
      await assert.rejects(worker.command('usage.open'), /Open or switch to a project workspace first to show the CLIProxy Usage panel\./);
      assert.ok(worker.logs.includes(`CLIProxy Usage open: failed stage=cli-refusal operation=open cliCode=${cliCode} cliDetail="${expectedLogDetail}"`));
      assert.ok(!worker.logs.join(' ').includes('C:\\private\\project'));
    });

    await withOpenCommand(t, {
      error: Object.assign(new Error('private cli details'), { code: 1 }),
      stdout: JSON.stringify({ ok: false, error: { code: cliCode, message } }),
    }, async (worker, host) => {
      const notices: unknown[] = [];
      host.respond('notifications.show', (params: unknown) => { notices.push(params); return { delivered: true }; });
      assert.equal(await worker.command('usage.open'), 'Open or switch to a project workspace first to show the CLIProxy Usage panel.');
      assert.equal(notices.length, 1);
    }, 'local.cliproxy-usage', undefined, { capabilities: ['storage:own', 'settings:own', 'notifications:show'] });
  }
});

test('status and palette command logs dispatch and validated panel-open acknowledgement', async t => {
  await withOpenCommand(t, { stdout: '{"ok":true,"result":{"kind":"panel","pluginKey":"local.cliproxy-usage","panelId":"usage"}}' }, async worker => {
    assert.equal(await worker.command('usage.open'), 'CLIProxy Usage opened');
    assert.ok(worker.logs.includes('CLIProxy Usage open: started'));
    assert.ok(worker.logs.includes('CLIProxy Usage open: succeeded'));
    assert.ok(!worker.logs.join(' ').includes('private'));
  });
});

test('status and palette command classifies process failures without leaking stderr or errors', async t => {
  for (const [fields, stage] of [
    [{ code: 1 }, 'exit'], [{ code: null, signal: 'SIGTERM', killed: false }, 'exit'], [{ code: 'ENOENT' }, 'spawn'], [{ code: 'ETIMEDOUT', killed: true }, 'timeout'],
    [{ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }, 'output-limit'], [{ code: 'private-error-code' }, 'spawn'],
  ] as const) {
    await withOpenCommand(t, { error: Object.assign(new Error('private failure must not be logged'), fields), stdout: 'private output must not be logged' }, async worker => {
      await assert.rejects(worker.command('usage.open'), /Could not open CLIProxy Usage panel/);
      assert.ok(worker.logs.some(line => line.startsWith(`CLIProxy Usage open: failed stage=${stage} operation=open`)));
      assert.ok(!worker.logs.join(' ').includes('private'));
    });
  }
});

test('one failed provider status still publishes the other provider and panel state', async () => {
  const host = mockHost({ capabilities: ['storage:own', 'settings:own'], settings: { profiles: JSON.stringify([{ id: 'fixture', label: 'Fixture', transport: 'local', configPath: '/unused/config.json', baseUrl: 'http://127.0.0.1:8318' }]) } });
  const worker = await mountWorker(workerModule, { host });
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    for (const failed of ['codex', 'claude', 'antigravity']) {
      const attempted: string[] = [];
      host.respond('statusBar.update', (params: { id: string }) => {
        attempted.push(params.id);
        if (params.id === failed) throw new Error('private host diagnostic must not be logged');
        return { ok: true };
      });
      const before = worker.posts.length;
      await worker.request('usage.mode', { mode: 'detailed' });
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.deepEqual(attempted, ['codex', 'claude', 'antigravity']);
      assert.ok(worker.posts.length > before, 'status failure must not suppress usage.changed');
      assert.equal(worker.posts.at(-1)!.event, 'usage.changed');
      assert.ok(worker.logs.some(line => line.includes(failed)));
      assert.ok(!worker.logs.join(' ').includes('private host diagnostic'));
    }
    host.respond('statusBar.update', { ok: true });
    const before = worker.posts.length;
    await worker.request('usage.mode', { mode: 'compact' });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(worker.posts.length > before, 'later publication must recover');
  } finally { await worker.deactivate(); }
});

test('Orca worker bridge collects and verifies Enabled through Direct CPA and Local accounts via Orca CLI', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'cliproxy-worker-'));
  const statePath = join(temp, 'state.json');
  await writeFile(statePath, JSON.stringify({ disabled: false }));
  let patchCount = 0;
  let rejectNextRead = false;
  let unavailableReads = 0;
  let holdNextRead = false; let readStarted!: () => void; let releaseRead!: () => void;
  const server = createServer(async (request, response) => {
    assert.equal(request.headers.authorization, 'Bearer test-secret');
    if (request.method === 'PATCH') {
      patchCount++;
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks).toString());
      await writeFile(statePath, JSON.stringify({ disabled: input.disabled }));
      if (patchCount === 2) unavailableReads = 1;
      // Simulate a committed write whose acknowledgement disappears.
      request.socket.destroy(); return;
    }
    if (rejectNextRead) { rejectNextRead = false; response.writeHead(401); response.end('{}'); return; }
    if (unavailableReads) { unavailableReads--; response.writeHead(503); response.end('{}'); return; }
    if (holdNextRead) { holdNextRead = false; readStarted(); await new Promise<void>(resolve => { releaseRead = resolve; }); }
    const state = JSON.parse(await readFile(statePath, 'utf8'));
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ files: [
      { name: 'fixture.json', auth_index: 'fixture', provider: 'codex', status: 'active', disabled: state.disabled, id_token: 'DO_NOT_LEAK' },
      { name: 'b'.repeat(56), email: 'a'.repeat(35), auth_index: 'claude-fixture', provider: 'claude', status: 'error', disabled: false,
        quota: { observed_at: 1794620296.136135, signals: { 'anthropic-ratelimit-unified-7d-utilization': 0.99, 'anthropic-ratelimit-unified-7d-reset': 1795143600 } } },
    ] }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const profilesJson = JSON.stringify([{ id: 'fixture', label: 'Fixture', transport: 'direct', baseUrl: `http://127.0.0.1:${port}` }]);
  const parsed = parseProfiles(profilesJson)[0]!;
  if (parsed.transport !== 'direct') throw new Error('expected direct');
  const host = mockHost({
    capabilities: ['storage:own', 'settings:own', 'secrets:own', 'notifications:show'],
    settings: { profiles: profilesJson },
    secrets: { [directSecretKey(parsed)]: 'test-secret' },
  });
  const worker = await mountWorker(workerModule, { host });
  try {
    const initial = await worker.request('usage.state') as unknown as View;
    strictJson(initial);
    assert.equal(initial.selectedHost, null);
    const selected = await worker.request('usage.selectHost', { id: 'fixture' }) as unknown as View;
    strictJson(selected);
    const snapshot = selected.snapshot!;
    assert.equal(snapshot.accounts[0]!.disabled, false);
    const ready = new Promise<void>(resolve => { readStarted = resolve; }); holdNextRead = true;
    const background = worker.request('usage.refresh'); await ready;
    const saving = worker.request('usage.toggle', { profileId: 'fixture', revision: snapshot.revision, snapshotId: snapshot.snapshotId, key: snapshot.accounts[0]!.key, disabled: true });
    await new Promise<void>(resolve => setImmediate(resolve)); assert.equal(patchCount, 0, 'Enabled waits for queued read revalidation');
    releaseRead(); await background;
    const result = await saving as unknown as View;
    strictJson(result);
    assert.equal(result.snapshot!.accounts[0]!.disabled, true);
    assert.equal(result.snapshot!.pending, 0);
    assert.equal(JSON.parse(await readFile(statePath, 'utf8')).disabled, true);
    assert.equal(patchCount, 1);
    const request = async (name: string, input?: any) => {
      strictJson(input ?? null);
      const result = await worker.request(name, input);
      strictJson(result);
      return result as unknown as View;
    };
    await request('usage.state');
    await request('usage.mode', { mode: 'detailed' });
    const refreshed = await request('usage.refresh');
    const target = (view: View) => ({ profileId: 'fixture', revision: view.snapshot!.revision, snapshotId: view.snapshot!.snapshotId, key: view.snapshot!.accounts[0]!.key });
    const rich = await request('usage.details', target(refreshed));
    assert.equal(rich.snapshot!.snapshotId, refreshed.snapshot!.snapshotId, 'quota-only read must preserve the authoritative Enabled target');
    await request('usage.details', target(rich));
    const unconfirmed = await request('usage.toggle', { ...target(rich), disabled: false });
    assert.equal(unconfirmed.snapshot!.pending, 0);
    assert.match(unconfirmed.snapshot!.accounts[0]!.mutationError ?? '', /Could not confirm Enabled change/);
    const reconciled = await request('usage.refresh');
    assert.equal(reconciled.snapshot!.pending, 0);
    assert.equal(reconciled.snapshot!.accounts[0]!.disabled, false);
    assert.equal(patchCount, 2);
    rejectNextRead = true;
    const rejected = await request('usage.refresh');
    assert.equal(rejected.snapshot!.rejected, true);
    const retried = await request('usage.retryAuthentication', { revision: rejected.snapshot!.revision });
    assert.equal(retried.snapshot!.rejected, false);
    const malformed: [string, JsonValue][] = [['usage.selectHost', null], ['usage.details', {}], ['usage.toggle', { ...target(retried), disabled: 'false' }], ['usage.mode', []], ['usage.includeLocal', 'true'], ['usage.displayAccount', { key: 1 }], ['usage.retryAuthentication', null], ['usage.reconcile', false]];
    for (const [name, input] of malformed) {
      await assert.rejects(worker.request(name, input));
    }
    assert.equal(patchCount, 2);
    assert.ok(!JSON.stringify(result).includes('DO_NOT_LEAK'));
    assert.ok(!JSON.stringify({ storage: host.data().storage, settings: host.data().settings }).includes('test-secret'));
    assert.deepEqual(worker.refusals, []);
    assert.ok(host.callsOf('statusBar.update').length >= 2);
    for (const status of host.callsOf('statusBar.update') as { text: string; tooltip: string }[]) {
      assert.ok(status.text.length <= 64);
      assert.ok(status.tooltip.length <= 256);
    }
  } finally {
    await worker.deactivate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(temp, { recursive: true, force: true });
  }
});

test('Local profile reads Codex and Claude accounts via Orca CLI without config or secret files', async t => {
  const cliPath = fileURLToPath(import.meta.url);
  const now = Date.now();
  const payload = {
    ok: true,
    result: {
      codex: { accounts: [{ id: 'acc-1', email: 'local@codex.test', displayName: 'Local Codex', workspaceLabel: 'Plus', updatedAt: now }], activeAccountId: 'acc-1' },
      claude: { accounts: [{ id: 'acc-2', email: 'local@claude.test', displayName: 'Local Claude', workspaceLabel: 'Pro', updatedAt: now }], activeAccountId: 'acc-2' },
      rateLimits: {
        codex: { status: 'ok', updatedAt: now, session: { usedPercent: 25, windowMinutes: 300, resetsAt: now + 3600_000 } },
        claude: { status: 'ok', updatedAt: now, weekly: { usedPercent: 40, windowMinutes: 10080, resetsAt: now + 86400_000 } },
        inactiveCodexAccounts: [],
        inactiveClaudeAccounts: [],
      },
    },
  };
  const run = t.mock.method(childProcess, 'execFile', ((program: string, args: string[], _opts: any, cb: Function) => {
    assert.equal(program, cliPath);
    assert.deepEqual(args, ['account', 'list', '--json']);
    queueMicrotask(() => cb(null, JSON.stringify(payload), ''));
    return {};
  }) as typeof childProcess.execFile);
  syncBuiltinESMExports();
  const host = mockHost({
    capabilities: ['storage:own', 'settings:own'],
    settings: { profiles: JSON.stringify([{ id: 'local', label: 'Local', transport: 'local' }]), orcaPath: cliPath },
  });
  const worker = await mountWorker(workerModule, { host });
  try {
    const view = await worker.request('usage.selectHost', { id: 'local' }) as View;
    strictJson(view);
    assert.equal(view.selectedHost, 'local');
    assert.equal(view.snapshot?.accounts.length, 2);
    assert.equal(view.snapshot?.accounts[0]!.email, 'local@codex.test');
    assert.equal(view.snapshot?.accounts[1]!.email, 'local@claude.test');
  } finally {
    await worker.deactivate();
    run.mock.restore();
    syncBuiltinESMExports();
  }
});


test('fallback plugin discovery opens non-local cliproxy-usage key when local open is refused', async t => {
  await withOpenCommand(t, {
    error: Object.assign(new Error('not found'), { code: 1 }),
    stdout: JSON.stringify({ ok: false, error: { code: 'not_found', message: 'Plugin not found' } }),
  }, async worker => {
    await assert.rejects(worker.command('usage.open'), /Could not open CLIProxy Usage panel/);
  }, 'local.cliproxy-usage', []);
});

test('worker sends debounced desktop notifications on host errors and pool quota restoration', async t => {
  let mode: 'exhausted' | 'restored' | 'error' = 'exhausted';
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (mode === 'error') return new Response(JSON.stringify({ error: 'bad auth' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
    if (url.endsWith('/credentials')) {
      return new Response(JSON.stringify({ files: [{ id: 'a', auth_index: 'auth-1', name: 'a.json', provider: 'codex', status: 'active', disabled: false }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.endsWith('/requests/api-call')) {
      const used = mode === 'exhausted' ? 100 : 20;
      return new Response(JSON.stringify({
        status_code: 200,
        body: JSON.stringify({
          plan_type: 'pro',
          rate_limit: { primary_window: { used_percent: used, reset_at: Math.floor((Date.now() + 7200_000) / 1000), limit_window_seconds: 18000 } },
        }),
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ credits: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  const notices: { title: string; body?: string }[] = [];
  const host = mockHost({
    capabilities: ['storage:own', 'settings:own', 'secrets:own', 'notifications:show'],
    settings: { profiles: '[]' },
    results: { 'secrets.protection': { status: 'os-keyring' } },
  });
  host.respond('notifications.show', (params: unknown) => {
    notices.push(params as { title: string; body?: string });
    return { delivered: true };
  });
  const worker = await mountWorker(workerModule, { host });
  try {
    await worker.request('usage.configureDirect', { id: 'remote', label: 'Remote CPA', baseUrl: 'https://cpa.example.test', apiKey: 'test-key', saveOnly: true });
    await worker.request('usage.selectHost', { id: 'remote' });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(notices.length, 0);

    mode = 'restored';
    await worker.request('usage.refresh');
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(notices.some(n => /5-hour quota is available again \(80% left\)\./.test(n.body ?? '')));

    const countBeforeError = notices.length;
    mode = 'error';
    await worker.request('usage.refresh');
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(notices.length, countBeforeError + 1);
    assert.match(notices.at(-1)?.body ?? '', /authentication failed/i);
  } finally {
    await worker.deactivate();
  }
});

test('usage.openClaude and usage.openCodex deliver targetProvider to new and open panels', async t => {
  await withOpenCommand(t, {
    stdout: JSON.stringify({ ok: true, result: { kind: 'panel', pluginKey: 'local.cliproxy-usage', panelId: 'usage' } }),
  }, async worker => {
    await worker.command('usage.openClaude');
    assert.deepEqual(worker.posts.filter(p => p.event === 'usage.provider').at(-1), { event: 'usage.provider', payload: { provider: 'claude' } });
    const firstState = await worker.request('usage.state') as View & { targetProvider?: string };
    assert.equal(firstState.targetProvider, 'claude');
    const secondState = await worker.request('usage.state') as View & { targetProvider?: string };
    assert.equal(secondState.targetProvider, undefined);

    await worker.command('usage.openCodex');
    assert.deepEqual(worker.posts.filter(p => p.event === 'usage.provider').at(-1), { event: 'usage.provider', payload: { provider: 'codex' } });
    const codexState = await worker.request('usage.state') as View & { targetProvider?: string };
    assert.equal(codexState.targetProvider, 'codex');

    await worker.command('usage.openAntigravity');
    assert.deepEqual(worker.posts.filter(p => p.event === 'usage.provider').at(-1), { event: 'usage.provider', payload: { provider: 'antigravity' } });
    const agyState = await worker.request('usage.state') as View & { targetProvider?: string };
    assert.equal(agyState.targetProvider, 'antigravity');
  });
});

test('usage.foreground reuses 3-minute quota cache while usage.refresh forces quota refresh', async t => {
  let quotaCalls = 0;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/credentials')) {
      return new Response(JSON.stringify({ files: [{ id: 'a', auth_index: 'auth-1', name: 'a.json', provider: 'codex', status: 'active', disabled: false }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.endsWith('/requests/api-call')) {
      quotaCalls++;
      return new Response(JSON.stringify({
        status_code: 200,
        body: JSON.stringify({ plan_type: 'plus', rate_limit: { primary_window: { used_percent: 25, reset_at: Math.floor((Date.now() + 7200_000) / 1000), limit_window_seconds: 18000 } } }),
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ credits: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  const host = mockHost({
    capabilities: ['storage:own', 'settings:own', 'secrets:own'],
    settings: { profiles: '[]' },
    results: { 'secrets.protection': { status: 'os-keyring' } },
  });
  const worker = await mountWorker(workerModule, { host });
  try {
    await worker.request('usage.configureDirect', { id: 'remote', label: 'Remote CPA', baseUrl: 'https://cpa.example.test', apiKey: 'test-key', saveOnly: true });
    await worker.request('usage.selectHost', { id: 'remote' });
    const afterSelect = quotaCalls;
    assert.ok(afterSelect >= 1);

    await worker.request('usage.foreground');
    assert.equal(quotaCalls, afterSelect);

    await worker.request('usage.refresh');
    assert.ok(quotaCalls > afterSelect);
  } finally {
    await worker.deactivate();
  }
});
