import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseProfiles } from '../src/profiles.ts';

test('profile parser accepts empty setup, minimal or legacy Local, and Direct profiles', () => {
  assert.deepEqual(parseProfiles('[]'), []);
  assert.equal(parseProfiles(JSON.stringify([{ id: 'local', label: 'Local', transport: 'local' }]))[0]?.transport, 'local');
  assert.equal(parseProfiles(JSON.stringify([{ id: 'local', label: 'Local', transport: 'local', configPath: '~/config.json', baseUrl: 'http://127.0.0.1:8318' }]))[0]?.transport, 'local');
  assert.equal(parseProfiles(JSON.stringify([{ id: 'cpa', label: 'CPA', transport: 'direct', baseUrl: 'https://cpa.example.test' }]))[0]?.transport, 'direct');
});

test('profile parser rejects unsupported transports and unsafe Direct origins', () => {
  assert.throws(() => parseProfiles(JSON.stringify([{ id: 'remote', label: 'Remote', transport: 'remote', target: 'user@host', configPath: '~/config.json', baseUrl: 'http://127.0.0.1:8318' }])));
  const direct = { id: 'cpa', label: 'CPA', transport: 'direct', baseUrl: 'https://cpa.example.test' };
  for (const baseUrl of ['http://example.com:8318', 'http://user@127.0.0.1:8318', 'https://cpa.example.test/path', 'https://cpa.example.test/?q=x']) {
    assert.throws(() => parseProfiles(JSON.stringify([{ ...direct, baseUrl }])));
  }
});
