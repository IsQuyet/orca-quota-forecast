import type { JsonValue, OrcaWorkerApi, PanelRequestContext } from 'orca/worker';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve as resolvePath } from 'node:path';
import { Controller } from './service.ts';
import { OperationFailure } from './failure.ts';
import type { Target } from './service.ts';
import { migrateProfiles, parseProfiles, serializeProfiles } from './profiles.ts';
import { runCollector } from './local.ts';
import { directErrorMessage, DirectFailure, directSecretKey, runDirect, testDirectConnection, canonicalBaseUrl } from './direct.ts';
import { discoverOrcaCli } from './platform.ts';
import { summary } from './summary.ts';
import type { Store } from './types.ts';
import { assertJson, toJson } from './json.mjs';

let cleanup: (() => void) | undefined;
let cliPathOverride: string | undefined;
type CliOperation = 'inspect' | 'list' | 'open';
type ObjectValue = Record<string, unknown>;

function isObject(value: unknown): value is ObjectValue { return typeof value === 'object' && value !== null && !Array.isArray(value); }
function params(input: unknown): Record<string, JsonValue> {
  assertJson(input);
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Request input must be an object');
  return input;
}
function target(input: unknown): Target {
  const value = params(input);
  const { profileId, revision, snapshotId, key } = value;
  if (typeof profileId !== 'string' || typeof revision !== 'string' || typeof snapshotId !== 'string' || typeof key !== 'string') {
    throw new Error('Request requires a host, revision, snapshot, and account key');
  }
  return { profileId, revision, snapshotId, key };
}

export default async function activate(orca: OrcaWorkerApi) {
  const store: Store = {
    get: key => orca.storage.get(key),
    set: async (key, value) => { await orca.storage.set(key, toJson(value)); },
  };
  let profiles: ReturnType<typeof parseProfiles> = [];
  let error: string | undefined;
  try {
    const migrated = migrateProfiles(await orca.settings.get('profiles'));
    profiles = migrated.profiles;
    if (migrated.removedSsh) {
      await orca.settings.set('profiles', migrated.serialized);
      orca.log(`Removed ${migrated.removedSsh} obsolete SSH connection profile(s).`);
    }
  } catch (caught) { error = caught instanceof Error ? caught.message : 'Invalid connection profiles'; }
  const transport = async (request: Parameters<typeof runCollector>[0], signal?: AbortSignal) => {
    if (request.profile.transport !== 'direct') return runCollector(request, signal);
    try {
      const key = await orca.secrets.get(directSecretKey(request.profile));
      return await runDirect(request, key, signal);
    } catch {
      return { error: 'Could not access the secure management key for this CPA connection.', code: 'secret-storage' };
    }
  };
  const controller = new Controller(profiles, store, transport, message => orca.log(message));
  controller.configurationError = error;
  await controller.initialize();
  const configuredCliPath = await orca.settings.get('orcaPath');
  cliPathOverride = typeof configuredCliPath === 'string' && configuredCliPath.trim() ? configuredCliPath : undefined;
  let updateTail = Promise.resolve();
  const update = () => {
    updateTail = updateTail.then(async () => {
      const view = controller.view();
      const host = view.profiles.find(p => p.id === view.selectedHost)?.label ?? 'No host selected';
      for (const provider of ['codex', 'claude']) {
        try {
          const status = summary(provider, view.snapshot, view.preferences, host);
          const item = { id: provider, ...status };
          assertJson(item);
          await orca.host.call('statusBar.update', item);
        } catch { orca.log(`Could not update CLIProxy Usage ${provider} status`); }
      }
      orca.panels.post('usage.changed', toJson({ version: view.version }));
    }).catch(() => { orca.log('Could not publish CLIProxy Usage state'); });
  };
  const unsubscribe = controller.onChange(update);
  const handle = (name: string, action: (input: JsonValue | undefined, context: PanelRequestContext) => unknown) => {
    orca.panels.handle(name, async (input, context) => {
      assertJson(input ?? null);
      return toJson(await action(input, context));
    });
  };
  handle('usage.state', () => controller.view());
  handle('usage.selectHost', input => controller.select(params(input).id));
  handle('usage.refresh', () => controller.refresh(true));
  handle('usage.details', (input, { signal }) => { const force = params(input).force === true; return controller.details(target(input), signal, force); });
  handle('usage.toggle', (input, { signal }) => {
    const { disabled } = params(input);
    if (typeof disabled !== 'boolean') throw new Error('Enabled must be a boolean');
    return controller.toggle({ ...target(input), disabled }, signal);
  });
  handle('usage.mode', input => controller.setMode(params(input).mode));
  handle('usage.retryAuthentication', input => controller.retryAuthentication(params(input).revision));
  handle('usage.reconcile', input => controller.reconcile(params(input).revision));
  handle('usage.configureDirect', async (input, { signal }) => {
    const value = params(input);
    const id = value.id;
    const label = value.label;
    if (typeof id !== 'string' || typeof label !== 'string' || typeof value.baseUrl !== 'string') throw new Error('Enter a profile ID, label and CPA service URL.');
    const baseUrl = canonicalBaseUrl(value.baseUrl);
    const rawProfiles = await orca.settings.get('profiles');
    if (typeof rawProfiles !== 'string') throw new Error('Connection profiles could not be loaded.');
    const current = migrateProfiles(rawProfiles).profiles;
    const inputProfile = { id, label, transport: 'direct', baseUrl };
    const next = parseProfiles(JSON.stringify([...current.filter(profile => profile.id !== id).map(({ revision: _revision, ...profile }) => profile), inputProfile]));
    const profile = next.find(entry => entry.id === id);
    if (!profile || profile.transport !== 'direct') throw new Error('Direct connection profile is invalid.');
    const protection = await orca.host.call('secrets.protection', {});
    if (protection.status !== 'os-keyring') throw new Error(directErrorMessage(new DirectFailure('secret-protection')));
    const slot = directSecretKey(profile);
    let key: string | null = typeof value.apiKey === 'string' ? value.apiKey.trim() : null;
    if (key && (key.length > 8192 || /[\x00-\x1f\x7f]/.test(key))) throw new Error('Management API key is invalid.');
    if (key) await orca.secrets.set(slot, key);
    else key = await orca.secrets.get(slot);
    if (!key) throw new Error(directErrorMessage(new DirectFailure('missing-key')));
    await orca.settings.set('profiles', serializeProfiles(next));
    controller.replaceProfiles(next);
    try {
      const result = await testDirectConnection(profile.baseUrl, key, signal);
      return { saved: true, connected: true, accountCount: result.accountCount, message: 'CPA connection succeeded.' };
    } catch (caught) {
      const message = caught instanceof DirectFailure ? directErrorMessage(caught) : 'CPA connection test failed.';
      return { saved: true, connected: false, message };
    }
  });
  orca.commands.register('usage.open', async () => {
    orca.log('CLIProxy Usage open: started');
    let stage = 'identity';
    let operation: CliOperation = 'inspect';
    try {
      const root = fileURLToPath(new URL('../', import.meta.url));
      const inspectValue = await cliJson(['plugin', 'inspect', root]);
      const inspect = isObject(inspectValue) ? inspectValue : {};
      const inspectPlugin = isObject(inspect.plugin) ? inspect.plugin : {};
      if (inspect.valid !== true || inspect.kind !== 'plugin' || inspectPlugin.pluginKey !== 'local.cliproxy-usage'
        || typeof inspect.contentHash !== 'string' || !/^[a-f0-9]{64}$/.test(inspect.contentHash)) throw new Error();
      operation = 'list';
      const listValue = await cliJson(['plugin', 'list']);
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
      const opened = await cliJson(['plugin', 'open', key, '--panel', 'usage']);
      if (!isObject(opened) || opened.kind !== 'panel' || opened.pluginKey !== key || opened.panelId !== 'usage') throw new Error();
      orca.log('CLIProxy Usage open: succeeded');
      return 'CLIProxy Usage opened';
    } catch (caught) {
      const failureStage = caught instanceof CliFailure ? caught.stage : caught instanceof DirectFailure ? caught.reason : stage;
      orca.log(`CLIProxy Usage open: failed stage=${failureStage} operation=${caught instanceof CliFailure ? caught.operation : operation}`);
      throw new Error(caught instanceof CliFailure && caught.stage === 'cli-missing'
        ? 'Orca CLI was not found. Set “Orca CLI path override” in the plugin settings.'
        : 'Could not open CLIProxy Usage panel');
    }
  });
  const settingsUnsubscribe = orca.settings.onDidChange(async ({ key }) => {
    if (key === 'orcaPath') {
      const value = await orca.settings.get('orcaPath');
      cliPathOverride = typeof value === 'string' && value.trim() ? value : undefined;
      return;
    }
    if (key !== 'profiles') return;
    try {
      const migrated = migrateProfiles(await orca.settings.get('profiles'));
      controller.replaceProfiles(migrated.profiles);
      if (migrated.removedSsh) {
        await orca.settings.set('profiles', migrated.serialized);
        orca.log(`Removed ${migrated.removedSsh} obsolete SSH connection profile(s).`);
      }
    } catch (caught) { controller.replaceProfiles([], caught instanceof Error ? caught.message : 'Invalid profiles'); }
  });
  const timer = setInterval(() => { void controller.refresh(); update(); }, 45000);
  timer.unref();
  cleanup = () => { clearInterval(timer); unsubscribe(); settingsUnsubscribe.dispose(); controller.dispose(); };
  update();
  // A new install waits for explicit host selection. Restarts resume only that host.
  if (controller.view().selectedHost) void controller.refresh();
}

export function deactivate() { cleanup?.(); cleanup = undefined; }

class CliFailure extends Error {
  constructor(readonly stage: string, readonly operation: CliOperation) { super('Orca CLI request failed'); }
}

async function cliJson(args: ['plugin', CliOperation, ...string[]]): Promise<unknown> {
  let program: string;
  try { program = await discoverOrcaCli(cliPathOverride ?? process.env.CLIPROXY_USAGE_ORCA); }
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
