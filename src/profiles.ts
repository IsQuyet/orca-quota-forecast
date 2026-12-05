import { createHash } from 'node:crypto';
import { canonicalBaseUrl } from './cpa/profile.ts';
import type { Profile } from './types.ts';

type ProfileInput = Record<string, unknown>;

function parseJson(value: unknown): unknown[] {
  if (typeof value !== 'string' || value.length > 32768) throw new Error('Connection profiles must be a JSON array');
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { throw new Error('Connection profiles must be valid JSON'); }
  if (!Array.isArray(parsed) || parsed.length > 16) throw new Error('Configure no more than 16 profiles');
  return parsed;
}

/** Parses current Local and Direct profile contracts. An empty list is valid during migration/setup. */
export function parseProfiles(value: unknown): Profile[] {
  const raw = parseJson(value);
  const ids = new Set<string>();
  return raw.map((input: unknown) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid connection profile');
    const x = input as ProfileInput;
    if (x.transport === 'ssh') throw new Error('SSH profiles were removed; use Direct or Local connections.');
    if (Object.keys(x).some(key => !['id', 'label', 'transport', 'configPath', 'baseUrl', 'secretPath'].includes(key))) throw new Error('Unknown connection profile field');
    if (typeof x.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(x.id) || ids.has(x.id)) throw new Error('Profile ids must be unique lowercase names');
    ids.add(x.id);
    if (typeof x.label !== 'string' || x.label.length < 1 || x.label.length > 100 || /[\x00-\x1f\x7f]/.test(x.label)) throw new Error('Invalid profile label');
    if (typeof x.baseUrl !== 'string') throw new Error('Management URL is required');
    if (x.transport === 'direct') {
      try { x.baseUrl = canonicalBaseUrl(x.baseUrl); } catch { throw new Error('Direct CPA requires HTTPS, or HTTP on a loopback address'); }
      if (x.configPath !== undefined || x.secretPath !== undefined) throw new Error('Direct profiles do not use local files');
    } else if (x.transport === 'local') {
      for (const field of ['configPath', 'secretPath']) {
        const path = x[field];
        if (field === 'secretPath' && path === undefined) continue;
        if (typeof path !== 'string' || path.length > 4096 || !/^(\/|~\/)/.test(path) || /[\x00-\x1f\x7f]/.test(path)) throw new Error('Paths must be absolute or home-relative');
      }
      if (x.target !== undefined) throw new Error('Local profiles do not use remote targets');
      if (!/^https?:\/\/(127(?:\.\d{1,3}){3}|\[::1\]):\d{1,5}\/?$/.test(x.baseUrl)) throw new Error('Management URL must be literal loopback with an explicit port');
      const url = new URL(x.baseUrl);
      if (!url.port || Number(url.port) < 1 || Number(url.port) > 65535) throw new Error('Invalid management port');
    } else {
      throw new Error('Transport must be direct or local');
    }
    const canonical = Object.fromEntries(Object.entries(x).filter(([key]) => key !== 'label' && key !== 'revision').sort(([a], [b]) => a.localeCompare(b)));
    return { ...x, revision: createHash('sha256').update(JSON.stringify(canonical)).digest('hex') } as Profile;
  });
}

/** Removes obsolete SSH entries while preserving valid Local and Direct profiles. */
export function migrateProfiles(value: unknown): { profiles: Profile[]; serialized: string; removedSsh: number } {
  const raw = parseJson(value);
  const remaining = raw.filter(input => !(input && typeof input === 'object' && !Array.isArray(input) && (input as ProfileInput).transport === 'ssh'));
  const profiles = parseProfiles(JSON.stringify(remaining));
  const serialized = serializeProfiles(profiles);
  return { profiles, serialized, removedSsh: raw.length - remaining.length };
}

export function serializeProfiles(profiles: Profile[]): string {
  return JSON.stringify(profiles.map(({ revision: _revision, ...profile }) => profile));
}
