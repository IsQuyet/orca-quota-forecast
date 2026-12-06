import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { mapOrcaAccounts, runCollector } from '../src/local.ts';
import { parseProfiles } from '../src/profiles.ts';

const profile = parseProfiles(JSON.stringify([{ id: 'local', label: 'Local', transport: 'local' }]))[0]!;
const request = { profile, operation: 'read' as const };
const cliStub = fileURLToPath(import.meta.url);

test('Local collection invokes orca account list --json and maps active, inactive, and system accounts', async t => {
  const now = Date.now();
  const future5h = new Date(now + 2 * 3600_000).toISOString();
  const future7d = new Date(now + 4 * 86400_000).toISOString();
  const payload = {
    ok: true,
    result: {
      codex: {
        accounts: [
          { id: 'codex-1', email: 'active@codex.test', displayName: 'Work Pro', workspaceLabel: 'Team', updatedAt: now },
          { id: 'codex-2', email: 'backup@codex.test', displayName: 'Backup Plus', updatedAt: now - 10_000 },
        ],
        activeAccountId: 'codex-1',
      },
      claude: {
        accounts: [],
        activeAccountId: null,
        systemDefault: { email: 'sys@claude.test', workspaceLabel: 'Max 20x' },
      },
      rateLimits: {
        codex: {
          provider: 'codex',
          status: 'ok',
          updatedAt: now,
          session: { usedPercent: 35, windowMinutes: 300, resetsAt: future5h },
          weekly: { usedPercent: 20, windowMinutes: 10080, resetsAt: future7d },
          usageMetadata: { planType: 'pro' },
        },
        inactiveCodexAccounts: [
          {
            accountId: 'codex-2',
            updatedAt: now - 5_000,
            rateLimits: {
              status: 'ok',
              updatedAt: now - 5_000,
              session: { usedPercent: 100, windowMinutes: 300, resetsAt: future5h },
              weekly: { usedPercent: 45, windowMinutes: 10080, resetsAt: future7d },
              usageMetadata: { planType: 'plus' },
            },
          },
        ],
        claude: {
          provider: 'claude',
          status: 'ok',
          updatedAt: now,
          session: { usedPercent: 15, windowMinutes: 300, resetsAt: future5h },
          weekly: { usedPercent: 5, windowMinutes: 10080, resetsAt: future7d },
        },
        inactiveClaudeAccounts: [],
      },
    },
  };

  t.mock.method(childProcess, 'execFile', ((program: string, args: string[], options: any, cb: Function) => {
    assert.equal(program, cliStub);
    assert.deepEqual(args, ['account', 'list', '--json']);
    assert.equal(options.windowsHide, true);
    assert.equal(options.shell, false);
    // Include leading UTF-8 BOM as PowerShell/Windows CLI output may emit.
    queueMicrotask(() => cb(null, '\uFEFF' + JSON.stringify(payload), ''));
    return {};
  }) as typeof childProcess.execFile);
  syncBuiltinESMExports();
  try {
    const read = await runCollector(request, undefined, cliStub);
    assert.equal(read.accounts?.length, 3);
    const activeCodex = read.accounts!.find(a => a.email === 'active@codex.test')!;
    assert.equal(activeCodex.available, true);
    assert.equal(activeCodex.plan, 'Pro 200');
    assert.equal(activeCodex.windows.length, 2);
    assert.equal(activeCodex.windows[0]!.usedPercent, 35);

    const backupCodex = read.accounts!.find(a => a.email === 'backup@codex.test')!;
    assert.equal(backupCodex.quotaBlocked, true);
    assert.equal(backupCodex.available, false);
    assert.equal(backupCodex.plan, 'Plus');

    const sysClaude = read.accounts!.find(a => a.provider === 'claude')!;
    assert.equal(sysClaude.email, 'sys@claude.test');
    assert.equal(sysClaude.plan, 'Max 20x');

    const batch = await runCollector({ profile, operation: 'quota-batch', identities: [activeCodex.identity] }, undefined, cliStub);
    assert.equal(batch.quotaObservations?.length, 1);
    assert.equal(batch.quotaObservations![0]!.rich.windows[0]!.usedPercent, 35);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('Local CLI failures expose bounded reasons without leaking diagnostics', async t => {
  for (const reason of ['exit', 'response', 'output-limit', 'spawn', 'cancelled', 'timeout', 'signal'] as const) {
    await t.test(reason, async t => {
      const abort = new AbortController();
      t.mock.method(childProcess, 'execFile', ((_p: string, _a: string[], _o: any, cb: Function) => {
        queueMicrotask(() => {
          if (reason === 'signal') cb(Object.assign(new Error('private signal'), { signal: 'SIGTERM' }), '', 'private');
          else if (reason === 'exit') cb(Object.assign(new Error('private exit'), { code: 2 }), '', 'private');
          else if (reason === 'output-limit') cb(Object.assign(new Error('private buf'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }), 'x', 'private');
          else if (reason === 'timeout') cb(Object.assign(new Error('private timed out'), { code: 'ETIMEDOUT', killed: true }), '', 'private');
          else if (reason === 'spawn') cb(Object.assign(new Error('private spawn'), { code: 'ENOENT' }), '', 'private');
          else if (reason === 'cancelled') { abort.abort(); cb(Object.assign(new Error('aborted'), { name: 'AbortError' }), '', ''); }
          else if (reason === 'response') cb(null, 'private not-json', '');
        });
        return {};
      }) as typeof childProcess.execFile);
      syncBuiltinESMExports();
      try {
        await assert.rejects(runCollector(request, abort.signal, cliStub), (error: any) => {
          assert.equal(error.reason, reason === 'signal' ? 'exit' : reason);
          assert.doesNotMatch(error.message, /private|not-json/);
          return true;
        });
      } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      }
    });
  }
});

test('Direct profiles cannot execute through the local collector', async () => {
  const directProfile = parseProfiles(JSON.stringify([{ id: 'direct', label: 'Direct', transport: 'direct', baseUrl: 'https://cpa.example.test' }]))[0]!;
  await assert.rejects(runCollector({ ...request, profile: directProfile }, undefined, cliStub), (error: any) => {
    assert.equal(error.reason, 'profile');
    return true;
  });
});

test('mapOrcaAccounts ignores malformed entries safely', () => {
  const empty = mapOrcaAccounts({ codex: { accounts: [null, {}], activeAccountId: null }, claude: {}, rateLimits: {} }, 1000);
  assert.deepEqual(empty, []);
});

test('mapOrcaAccounts maps Antigravity accounts and grouped model buckets without merging model groups', () => {
  const now = Date.now();
  const future5h = new Date(now + 2 * 3600_000).toISOString();
  const future7d = new Date(now + 4 * 86400_000).toISOString();
  const accounts = mapOrcaAccounts({
    codex: { accounts: [], activeAccountId: null },
    claude: { accounts: [], activeAccountId: null },
    antigravity: {
      accounts: [
        { id: 'agy-1', email: 'agy1@example.test', authMethod: 'oauth-personal', updatedAt: now },
        { id: 'agy-2', email: 'agy2@example.test', authMethod: 'oauth-business', updatedAt: now },
      ],
      activeAccountId: 'agy-1',
    },
    rateLimits: {
      antigravityAccounts: [
        {
          accountId: 'agy-1',
          active: true,
          rateLimits: {
            status: 'ok',
            updatedAt: now,
            buckets: [
              { name: 'Gemini Models · Five Hour', group: 'Gemini Models', windowName: 'Five Hour Limit Remaining', windowMinutes: 300, usedPercent: 20, resetsAt: future5h },
              { name: 'Gemini Models · Weekly', group: 'Gemini Models', windowName: 'Weekly Limit Remaining', windowMinutes: 10080, usedPercent: 10, resetsAt: future7d },
              { name: 'Claude and GPT models · Five Hour', group: 'Claude and GPT models', windowName: 'Five Hour Limit Remaining', windowMinutes: 300, usedPercent: 100, resetsAt: future5h },
              { name: 'Claude and GPT models · Weekly', group: 'Claude and GPT models', windowName: 'Weekly Limit Remaining', windowMinutes: 10080, usedPercent: 50, resetsAt: future7d },
            ],
          },
        },
        {
          accountId: 'agy-2',
          active: false,
          rateLimits: {
            status: 'ok',
            updatedAt: now,
            buckets: [
              { name: 'Gemini Models · Five Hour', group: 'Gemini Models', windowName: 'Five Hour Limit Remaining', windowMinutes: 300, usedPercent: 0, resetsAt: future5h },
            ],
          },
        },
      ],
    },
  }, now);

  assert.equal(accounts.length, 2);
  assert.equal(accounts[0]!.provider, 'antigravity');
  assert.equal(accounts[0]!.plan, 'Personal');
  assert.equal(accounts[0]!.windows.length, 4);
  assert.deepEqual(accounts[0]!.windows.map(w => `${w.group}:${w.minutes}`), [
    'Gemini Models:300',
    'Gemini Models:10080',
    'Claude & GPT:300',
    'Claude & GPT:10080',
  ]);
  assert.equal(accounts[1]!.plan, 'Business');
  assert.equal(accounts[1]!.windows.length, 1);
});
