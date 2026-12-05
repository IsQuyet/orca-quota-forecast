import { test } from 'node:test';
import assert from 'node:assert/strict';
import { discoverOrcaCli } from '../src/orca/discovery.ts';
import { OperationFailure } from '../src/failure.ts';

test('Orca CLI discovery uses the session executable and never falls back to Linux screen-reader orca', async () => {
  const executable = await discoverOrcaCli(undefined, {
    platform: 'win32', env: { ORCA_CLI_COMMAND: 'C:\\Orca\\orca.exe' },
    isFile: async path => path === 'C:\\Orca\\orca.exe',
  });
  assert.equal(executable, 'C:\\Orca\\orca.exe');
  const checked: string[] = [];
  await assert.rejects(discoverOrcaCli(undefined, {
    platform: 'linux', env: { PATH: '/usr/bin' },
    isFile: async path => { checked.push(path); return path === '/usr/bin/orca'; },
  }), error => error instanceof OperationFailure && error.reason === 'cli-missing');
  assert.ok(!checked.includes('/usr/bin/orca'));
});
