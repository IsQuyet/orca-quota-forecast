import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { DirectFailure } from './errors.ts';
import type { Profile } from '../types.ts';

function isLoopback(host: string): boolean {
  const value = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (value === 'localhost' || value === '::1') return true;
  if (isIP(value) === 4 && value.startsWith('127.')) {
    const octets = value.split('.');
    return octets.length === 4 && octets.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255);
  }
  return false;
}

/** Validates the only management origin to which a stored key may be sent. */
export function canonicalBaseUrl(input: unknown): string {
  if (typeof input !== 'string' || input.length > 2048 || /[\x00-\x20\x7f]/.test(input)) throw new DirectFailure('profile');
  let url: URL;
  try { url = new URL(input); } catch { throw new DirectFailure('profile'); }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.search || url.hash || !url.hostname || url.pathname !== '/') {
    throw new DirectFailure('profile');
  }
  if (url.protocol === 'http:' && !isLoopback(url.hostname)) throw new DirectFailure('profile');
  if (url.port && (!/^\d{1,5}$/.test(url.port) || Number(url.port) < 1 || Number(url.port) > 65535)) throw new DirectFailure('profile');
  return url.origin;
}

export function directSecretKey(profile: Profile): string {
  if (profile.transport !== 'direct') throw new DirectFailure('profile');
  const binding = `${profile.id}\0${canonicalBaseUrl(profile.baseUrl)}\0${profile.revision}`;
  return `cpa-management-${createHash('sha256').update(binding).digest('hex')}`;
}
