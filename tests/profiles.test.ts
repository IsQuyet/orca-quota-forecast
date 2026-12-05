import { test } from 'node:test';
import assert from 'node:assert/strict';
import { migrateProfiles, parseProfiles } from '../src/profiles.ts';

const legacyProfiles = [
  { id: 'local', label: 'Local', transport: 'local', configPath: '~/config.json', baseUrl: 'http://127.0.0.1:8318' },
  { id: 'remote', label: 'Remote', transport: 'ssh', target: 'user@proxy.example.test', configPath: '~/config.json', baseUrl: 'http://127.0.0.1:8318' },
  { id: 'cpa', label: 'CPA', transport: 'direct', baseUrl: 'https://cpa.example.test' },
];

test('SSH profile migration removes only SSH entries and preserves supported connections', () => {
  const migrated = migrateProfiles(JSON.stringify(legacyProfiles));
  assert.equal(migrated.removedSsh, 1);
  assert.deepEqual(migrated.profiles.map(profile => profile.id), ['local', 'cpa']);
  assert.deepEqual(JSON.parse(migrated.serialized), [legacyProfiles[0], legacyProfiles[2]]);
});

test('SSH-only settings migrate to an empty list so Direct setup remains available', () => {
  const migrated = migrateProfiles(JSON.stringify([legacyProfiles[1]]));
  assert.equal(migrated.removedSsh, 1);
  assert.deepEqual(migrated.profiles, []);
  assert.equal(migrated.serialized, '[]');
});

test('current profile parser rejects SSH, accepts empty setup state, and validates Direct origins', () => {
  assert.deepEqual(parseProfiles('[]'), []);
  assert.throws(() => parseProfiles(JSON.stringify([legacyProfiles[1]])), /SSH profiles were removed/);
  assert.equal(parseProfiles(JSON.stringify([legacyProfiles[0]]))[0]?.transport, 'local');
  assert.equal(parseProfiles(JSON.stringify([legacyProfiles[2]]))[0]?.transport, 'direct');
  for (const baseUrl of ['http://example.com:8318', 'http://user@127.0.0.1:8318', 'https://cpa.example.test/path', 'https://cpa.example.test/?q=x']) {
    assert.throws(() => parseProfiles(JSON.stringify([{ ...legacyProfiles[2]!, baseUrl }])));
  }
});
