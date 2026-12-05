import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve as resolvePath } from 'node:path';
import { OperationFailure } from '../failure.ts';
import { discoverOrcaCli } from './discovery.ts';

type CliOperation = 'inspect' | 'list' | 'open';
type ObjectValue = Record<string, unknown>;

function isObject(value: unknown): value is ObjectValue { return typeof value === 'object' && value !== null && !Array.isArray(value); }

class CliFailure extends Error {
  constructor(readonly stage: string, readonly operation: CliOperation) { super('Orca CLI request failed'); }
}

async function cliJson(args: ['plugin', CliOperation, ...string[]], override?: string): Promise<unknown> {
  let program: string;
  try { program = await discoverOrcaCli(override ?? process.env.CLIPROXY_USAGE_ORCA); }
  catch (error) { throw new CliFailure(error instanceof OperationFailure ? error.reason : 'spawn', args[1]); }
  const env = { ...process.env };
  delete env.ORCA_ENVIRONMENT;
  delete env.ORCA_ENVIRONMENT_ID;
  delete env.ORCA_PAIRING_CODE;
  return new Promise((resolve, reject) => {
    execFile(program, [...args, ...(args[1] === 'inspect' ? [] : ['--environment', 'local']), '--json'], {
      env, timeout: 10000, maxBuffer: 65536, windowsHide: true, shell: false,
    }, (error, stdout) => {
      if (error) {
        const stage = error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'output-limit'
          : error.killed || error.code === 'ETIMEDOUT' ? 'timeout' : typeof error.code === 'number' || error.signal ? 'exit' : 'spawn';
        reject(new CliFailure(stage, args[1])); return;
      }
      try {
        const response: unknown = JSON.parse(stdout);
        if (!isObject(response) || response.ok !== true) throw new Error();
        resolve(response.result);
      } catch { reject(new CliFailure('response', args[1])); }
    });
  });
}

/** Opens this exact plugin source's installed panel after identity and acknowledgement checks. */
export async function openUsagePanel(log: (message: string) => void, override?: string): Promise<string> {
  log('CLIProxy Usage open: started');
  let stage = 'identity';
  let operation: CliOperation = 'inspect';
  try {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const inspectValue = await cliJson(['plugin', 'inspect', root], override);
    const inspect = isObject(inspectValue) ? inspectValue : {};
    const inspectPlugin = isObject(inspect.plugin) ? inspect.plugin : {};
    if (inspect.valid !== true || inspect.kind !== 'plugin' || inspectPlugin.pluginKey !== 'local.cliproxy-usage'
      || typeof inspect.contentHash !== 'string' || !/^[a-f0-9]{64}$/.test(inspect.contentHash)) throw new Error();
    operation = 'list';
    const listValue = await cliJson(['plugin', 'list'], override);
    const list = isObject(listValue) ? listValue : {};
    if (!Array.isArray(list.plugins)) throw new Error();
    const plugins = list.plugins.filter(isObject);
    const matches = plugins.filter(plugin => {
      const source = isObject(plugin.source) ? plugin.source : {};
      return typeof plugin.pluginKey === 'string' && /^[a-z0-9][a-z0-9-]*\.cliproxy-usage$/.test(plugin.pluginKey) && source.contentHash === inspect.contentHash;
    });
    const local = matches.filter(plugin => {
      const source = isObject(plugin.source) ? plugin.source : {};
      return source.kind === 'local-path' && typeof source.reference === 'string' && resolvePath(source.reference) === resolvePath(root);
    });
    const candidates = local.length ? local : matches;
    if (candidates.length !== 1 || typeof candidates[0]?.pluginKey !== 'string') throw new Error();
    const key = candidates[0].pluginKey;
    stage = 'response';
    operation = 'open';
    const opened = await cliJson(['plugin', 'open', key, '--panel', 'usage'], override);
    if (!isObject(opened) || opened.kind !== 'panel' || opened.pluginKey !== key || opened.panelId !== 'usage') throw new Error();
    log('CLIProxy Usage open: succeeded');
    return 'CLIProxy Usage opened';
  } catch (caught) {
    const failureStage = caught instanceof CliFailure ? caught.stage : stage;
    log(`CLIProxy Usage open: failed stage=${failureStage} operation=${caught instanceof CliFailure ? caught.operation : operation}`);
    throw new Error(caught instanceof CliFailure && caught.stage === 'cli-missing'
      ? 'Orca CLI was not found. Set “Orca CLI path override” in the plugin settings.'
      : 'Could not open CLIProxy Usage panel');
  }
}
