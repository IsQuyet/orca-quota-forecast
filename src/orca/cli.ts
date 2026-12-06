import { execFile } from 'node:child_process';
import { OperationFailure } from '../failure.ts';
import { discoverOrcaCli } from './discovery.ts';

type CliOperation = 'list' | 'open';
type ObjectValue = Record<string, unknown>;

function isObject(value: unknown): value is ObjectValue { return typeof value === 'object' && value !== null && !Array.isArray(value); }

class CliFailure extends Error {
  constructor(readonly stage: string, readonly operation: CliOperation, readonly cliCode?: string, readonly cliDetail?: string, readonly exitCode?: number) { super('Orca CLI request failed'); }
}

function refusal(stdout: string): { code: string; detail: string | null } | undefined {
  try {
    const response: unknown = JSON.parse(stdout);
    if (!isObject(response) || response.ok !== false || !isObject(response.error)) return undefined;
    const code = typeof response.error.code === 'string' ? response.error.code : 'refused';
    const message = typeof response.error.message === 'string' ? response.error.message : '';
    const detail = message.replace(/[\x00-\x1f\x7f]/g, ' ')
      .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
      .replace(/(?:[A-Za-z]:\\|\\\\|\/)[^\s"'<>]*/g, '[path]')
      .slice(0, 160).trim();
    return { code, detail: detail || null };
  } catch { return undefined; }
}

async function cliJson(args: ['plugin', CliOperation, ...string[]], override?: string): Promise<unknown> {
  let program: string;
  try { program = await discoverOrcaCli(override ?? process.env.CLIPROXY_USAGE_ORCA); }
  catch (error) { throw new CliFailure(error instanceof OperationFailure ? error.reason : 'spawn', args[1]); }
  return new Promise((resolve, reject) => {
    execFile(program, [...args, '--environment', 'local', '--json'], {
      timeout: 10000, maxBuffer: 65536, windowsHide: true, shell: false,
    }, (error, stdout) => {
      if (error) {
        const refused = refusal(String(stdout));
        if (refused) { reject(new CliFailure('cli-refusal', args[1], refused.code, refused.detail ?? undefined)); return; }
        const stage = error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'output-limit'
          : error.killed || error.code === 'ETIMEDOUT' ? 'timeout' : typeof error.code === 'number' || error.signal ? 'exit' : 'spawn';
        const exitCode = typeof error.code === 'number' ? error.code : undefined;
        reject(new CliFailure(stage, args[1], undefined, undefined, exitCode)); return;
      }
      try {
        const response: unknown = JSON.parse(stdout);
        if (!isObject(response) || response.ok !== true) throw new Error();
        resolve(response.result);
      } catch { reject(new CliFailure('response', args[1])); }
    });
  });
}

async function resolvePluginKey(override?: string): Promise<string> {
  const listValue = await cliJson(['plugin', 'list'], override);
  const plugins = isObject(listValue) && Array.isArray(listValue.plugins) ? listValue.plugins.filter(isObject) : [];
  const match = plugins.find(p => typeof p.pluginKey === 'string' && p.pluginKey === 'local.cliproxy-usage')
    ?? plugins.find(p => typeof p.pluginKey === 'string' && p.pluginKey.endsWith('.cliproxy-usage'));
  if (!match || typeof match.pluginKey !== 'string') throw new CliFailure('identity', 'list');
  return match.pluginKey;
}

function isWorkspaceMissingRefusal(failure?: CliFailure): boolean {
  if (!failure || failure.stage !== 'cli-refusal') return false;
  if (failure.cliCode === 'no_workspace') return true;
  return failure.cliCode === 'invalid_argument' && /open workspace|none is showing/i.test(failure.cliDetail ?? '');
}

const WORKSPACE_HINT = 'Open or switch to a project workspace first to show the Quota Forecast panel.';

export type OpenPanelOutcome = { opened: boolean; message: string };

/** Opens the installed Quota Forecast panel via Orca CLI without throwing across commands IPC. */
export async function openUsagePanel(
  log: (message: string) => void,
  override?: string,
): Promise<OpenPanelOutcome> {
  log('Quota Forecast open: started');
  try {
    let opened: unknown;
    try {
      opened = await cliJson(['plugin', 'open', 'local.cliproxy-usage', '--panel', 'usage'], override);
    } catch (caught) {
      if (caught instanceof CliFailure && caught.stage === 'cli-refusal' && !isWorkspaceMissingRefusal(caught)) {
        const key = await resolvePluginKey(override);
        opened = await cliJson(['plugin', 'open', key, '--panel', 'usage'], override);
      } else {
        throw caught;
      }
    }
    if (!isObject(opened) || opened.kind !== 'panel' || opened.panelId !== 'usage'
      || typeof opened.pluginKey !== 'string' || !opened.pluginKey.endsWith('.cliproxy-usage')) {
      throw new CliFailure('response', 'open');
    }
    log('Quota Forecast open: succeeded');
    return { opened: true, message: 'Quota Forecast opened' };
  } catch (caught) {
    const failure = caught instanceof CliFailure ? caught : undefined;
    const fields = [
      `stage=${failure?.stage ?? 'response'}`,
      `operation=${failure?.operation ?? 'open'}`,
      ...(failure?.cliCode ? [`cliCode=${failure.cliCode}`] : []),
      ...(failure?.cliDetail ? [`cliDetail=${JSON.stringify(failure.cliDetail)}`] : []),
      ...(failure?.exitCode === undefined ? [] : [`exitCode=${failure.exitCode}`]),
    ];
    log(`Quota Forecast open: failed ${fields.join(' ')}`);
    const message = isWorkspaceMissingRefusal(failure)
      ? WORKSPACE_HINT
      : failure?.stage === 'cli-missing'
        ? 'Orca CLI was not found. Set “Orca CLI path override” in the plugin settings.'
        : 'Could not open Quota Forecast panel. Open a project workspace first and try again.';
    return { opened: false, message };
  }
}
