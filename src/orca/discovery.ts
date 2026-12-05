import { stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join, win32 } from 'node:path';
import { OperationFailure } from '../failure.ts';

/** Orca CLI discovery for the command that opens the plugin panel on each desktop platform. */
export interface Env { [key: string]: string | undefined }
export interface Probe {
  platform?: NodeJS.Platform;
  env?: Env;
  isFile?: (path: string) => Promise<boolean>;
}

async function defaultIsFile(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile(); } catch { return false; }
}

function validOverride(value: unknown, platform: NodeJS.Platform): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 4096 || /[\x00-\x1f\x7f]/.test(trimmed)) throw new OperationFailure('profile');
  const absolute = platform === 'win32' ? win32.isAbsolute(trimmed) && /^[A-Za-z]:[\\/]|^\\\\/.test(trimmed) : isAbsolute(trimmed);
  if (!absolute) throw new OperationFailure('profile');
  return trimmed;
}

function pathEntries(env: Env, platform: NodeJS.Platform): string[] {
  const raw = platform === 'win32' ? (env.Path ?? env.PATH ?? env.path ?? '') : (env.PATH ?? '');
  return raw.split(platform === 'win32' ? ';' : delimiter).map(entry => entry.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
}

async function resolveOnPath(name: string, probe: Probe): Promise<string | null> {
  const platform = probe.platform ?? process.platform;
  const env = probe.env ?? process.env;
  const isFile = probe.isFile ?? defaultIsFile;
  const names = platform === 'win32' ? [`${name}.exe`] : [name];
  const joinPath = platform === 'win32' ? win32.join : join;
  const absolute = platform === 'win32' ? win32.isAbsolute : isAbsolute;
  for (const directory of pathEntries(env, platform)) {
    if (!absolute(directory)) continue;
    for (const candidate of names) {
      const full = joinPath(directory, candidate);
      if (await isFile(full)) return full;
    }
  }
  return null;
}

export async function discoverOrcaCli(override: string | undefined, probe: Probe = {}): Promise<string> {
  const platform = probe.platform ?? process.platform;
  const env = probe.env ?? process.env;
  const isFile = probe.isFile ?? defaultIsFile;
  const explicit = validOverride(override ?? env.ORCA_CLI_COMMAND, platform);
  if (explicit) { if (await isFile(explicit)) return explicit; throw new OperationFailure('cli-missing'); }
  // On Linux, bare `orca` is commonly the GNOME screen reader. Use Orca's IDE CLI name.
  const commandName = platform === 'linux' ? 'orca-ide' : 'orca';
  const onPath = await resolveOnPath(commandName, probe);
  if (onPath) return onPath;
  const known: string[] = [];
  if (platform === 'darwin') known.push('/Applications/Orca.app/Contents/Resources/bin/orca');
  if (platform === 'linux') known.push('/usr/bin/orca-ide', '/usr/local/bin/orca-ide');
  if (platform === 'win32' && env.LOCALAPPDATA) known.push(win32.join(env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'));
  for (const candidate of known) if (await isFile(candidate)) return candidate;
  throw new OperationFailure('cli-missing');
}
