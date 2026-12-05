import { OperationFailure } from './failure.ts';
import type { FailureReason } from './failure.ts';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { parseProfiles } from './profiles.ts';
import type { CollectorRequest, CollectorResult, Profile } from './types.ts';

const BOOTSTRAP = "import sys,json;d=json.load(sys.stdin);exec(compile(d['source'],'collector','exec'));main(d['input'])";
const PYTHON = '/usr/bin/python3';
const MAX_OUTPUT = 1024 * 1024;

export function commandFor(profile: Profile): { program: string; args: string[] } {
  const { revision: _revision, ...input } = profile;
  parseProfiles(JSON.stringify([input]));
  if (profile.transport !== 'local') throw new OperationFailure('profile');
  return { program: PYTHON, args: ['-I', '-c', BOOTSTRAP] };
}

export async function runCollector(request: CollectorRequest, signal?: AbortSignal): Promise<CollectorResult> {
  let source: string;
  try { source = await readFile(new URL('./collector.py', import.meta.url), 'utf8'); }
  catch { throw new OperationFailure('source'); }
  let command: ReturnType<typeof commandFor>;
  try { command = commandFor(request.profile); } catch { throw new OperationFailure('profile'); }
  if (signal?.aborted) throw new OperationFailure('cancelled');
  const { program, args } = command;
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn> & { stdin: NonNullable<ReturnType<typeof spawn>['stdin']>; stdout: NonNullable<ReturnType<typeof spawn>['stdout']>; stderr: NonNullable<ReturnType<typeof spawn>['stderr']> };
    try { child = spawn(program, args, { stdio: ['pipe', 'pipe', 'pipe'], shell: false }); }
    catch { reject(new OperationFailure('spawn')); return; }
    let stdout = ''; let bytes = 0; let failed = false;
    const stop = (reason: FailureReason) => {
      if (failed) return;
      failed = true;
      child.kill('SIGTERM');
      reject(new OperationFailure(reason));
    };
    const timer = setTimeout(() => stop('timeout'), 60000);
    const abort = () => stop('cancelled');
    signal?.addEventListener('abort', abort, { once: true });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > MAX_OUTPUT) stop('output-limit');
      else stdout += chunk;
    });
    child.stderr.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT) stop('output-limit');
    });
    child.stdin.on('error', () => stop('input'));
    child.on('error', () => stop('spawn'));
    child.on('close', (code, exitSignal) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (failed) return;
      if (code !== 0) { reject(new OperationFailure('exit', code, exitSignal)); return; }
      try {
        const result = JSON.parse(stdout) as CollectorResult;
        if (!result || typeof result !== 'object' || (!result.error && !Array.isArray(result.accounts))) throw new Error();
        resolve(result);
      } catch { reject(new OperationFailure('response')); }
    });
    child.stdin.end(JSON.stringify({ source, input: request }));
  });
}
