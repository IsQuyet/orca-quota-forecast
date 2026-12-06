import type { JsonValue, OrcaWorkerApi, PanelRequestContext } from 'orca/worker';
import { randomUUID } from 'node:crypto';
import { Controller } from './service.ts';
import { openUsagePanel } from './orca/cli.ts';
import type { Target } from './service.ts';
import { parseProfiles, serializeProfiles } from './profiles.ts';
import { runCollector } from './local.ts';
import { directErrorMessage, DirectFailure } from './cpa/errors.ts';
import { directSecretKey, canonicalBaseUrl } from './cpa/profile.ts';
import { runDirect, testDirectConnection } from './cpa/index.ts';
import { summary } from './summary.ts';
import { cyclePools, periodLabel } from './cycle.mjs';
import type { Store } from './types.ts';
import { toJson } from './json.mjs';

let cleanup: (() => void) | undefined;
let cliPathOverride: string | undefined;
function params(input: unknown): Record<string, JsonValue> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Request input must be an object');
  return input as Record<string, JsonValue>;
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
  try { profiles = parseProfiles(await orca.settings.get('profiles')); }
  catch (caught) { error = caught instanceof Error ? caught.message : 'Invalid connection profiles'; }
  const transport = async (request: Parameters<typeof runCollector>[0], signal?: AbortSignal) => {
    if (request.profile.transport !== 'direct') return runCollector(request, signal, cliPathOverride);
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
  const notify = async (title: string, body: string): Promise<boolean> => {
    if (!orca.host.has('notifications.show')) return false;
    try {
      const result = await orca.host.call('notifications.show', { title, body });
      return result.delivered;
    } catch {
      return false;
    }
  };
  const lastAlertKey = new Map<string, string>();
  const lastPoolValues = new Map<string, number>();
  let updateTail = Promise.resolve();
  const update = () => {
    updateTail = updateTail.then(async () => {
      const view = controller.view();
      const host = view.profiles.find(p => p.id === view.selectedHost)?.label ?? 'No host selected';
      for (const provider of ['codex', 'claude', 'antigravity']) {
        try {
          const status = summary(provider, view.snapshot, view.preferences, host);
          await orca.host.call('statusBar.update', { id: provider, ...status });
        } catch { orca.log(`Could not update CLIProxy Usage ${provider} status`); }
      }
      if (view.selectedHost && view.snapshot) {
        const snapshot = view.snapshot;
        const alertKey = snapshot.rejected ? 'rejected' : (snapshot.error ?? '');
        if (!alertKey) {
          lastAlertKey.delete(view.selectedHost);
        } else if (lastAlertKey.get(view.selectedHost) !== alertKey) {
          lastAlertKey.set(view.selectedHost, alertKey);
          void notify(
            `CLIProxy Usage · ${host}`,
            snapshot.rejected ? 'Management authentication failed. Check connection settings.' : alertKey,
          );
        }
        if (!snapshot.rejected) {
          for (const provider of ['codex', 'claude', 'antigravity'] as const) {
            const label = provider === 'codex' ? 'Codex' : provider === 'claude' ? 'Claude' : 'Antigravity';
            for (const pool of cyclePools(snapshot.accounts, provider)) {
              if (!pool.points.length) continue;
              const current = Math.round(pool.points[0]!.value);
              const poolKey = `${view.selectedHost}:${provider}:${pool.group ?? ''}:${pool.period}`;
              const previous = lastPoolValues.get(poolKey);
              lastPoolValues.set(poolKey, current);
              if (previous !== undefined && previous <= 0 && current > 0) {
                const cycleName = pool.group ? `${pool.group} · ${periodLabel(pool.period)}` : periodLabel(pool.period);
                void notify(`CLIProxy Usage · ${label}`, `${cycleName} quota is available again (${current}% left).`);
              }
            }
          }
        }
      }
      orca.panels.post('usage.changed', toJson({ version: view.version }));
    }).catch(() => { orca.log('Could not publish CLIProxy Usage state'); });
  };
  const ACTIVE_POLL_MS = 45000;
  const IDLE_POLL_MS = 180000;
  let lastPanelActivityAt = 0;
  let lastBackgroundPollAt = Date.now();
  let pendingProvider: 'codex' | 'claude' | 'antigravity' | null = null;
  let pendingProviderAt = 0;
  const unsubscribe = controller.onChange(update);
  const handle = (name: string, action: (input: JsonValue | undefined, context: PanelRequestContext) => unknown) => {
    orca.panels.handle(name, async (input, context) => {
      lastPanelActivityAt = Date.now();
      return toJson(await action(input, context));
    });
  };
  handle('usage.state', () => {
    const now = Date.now();
    const view = controller.view();
    if (view.selectedHost && !view.snapshot?.rejected && now - lastBackgroundPollAt >= ACTIVE_POLL_MS) {
      lastBackgroundPollAt = now;
      void controller.refresh(false, false);
    }
    const targetProvider = pendingProvider && now - pendingProviderAt <= 15000 ? pendingProvider : null;
    pendingProvider = null;
    return targetProvider ? { ...view, targetProvider } : view;
  });
  handle('usage.selectHost', input => controller.select(params(input).id));
  handle('usage.refresh', () => controller.refresh(true));
  handle('usage.refreshPool', input => {
    const value = params(input);
    return controller.refreshAccounts({ profileId: value.profileId, revision: value.revision, keys: value.keys });
  });
  handle('usage.foreground', () => {
    const view = controller.view();
    if (!view.selectedHost || view.snapshot?.rejected) return view;
    lastBackgroundPollAt = Date.now();
    return controller.refresh(false, false);
  });
  handle('usage.details', (input, { signal }) => { const force = params(input).force === true; return controller.details(target(input), signal, force); });
  handle('usage.toggle', (input, { signal }) => {
    const { disabled } = params(input);
    if (typeof disabled !== 'boolean') throw new Error('Enabled must be a boolean');
    return controller.toggle({ ...target(input), disabled }, signal);
  });
  handle('usage.mode', input => controller.setMode(params(input).mode));
  handle('usage.includeLocal', input => controller.setIncludeLocal(params(input).includeLocal));
  handle('usage.retryAuthentication', input => controller.retryAuthentication(params(input).revision));
  handle('usage.reconcile', input => controller.reconcile(params(input).revision));
  const resolveDirectDraft = async (input: unknown) => {
    const value = params(input);
    const suppliedId = value.id;
    if (suppliedId !== undefined && suppliedId !== null && typeof suppliedId !== 'string') throw new Error('Connection profile is invalid.');
    const id = typeof suppliedId === 'string' && suppliedId ? suppliedId : randomUUID();
    const baseUrl = canonicalBaseUrl(typeof value.baseUrl === 'string' && value.baseUrl.trim() ? value.baseUrl.trim() : 'http://127.0.0.1:8317');
    const suppliedLabel = typeof value.label === 'string' ? value.label.trim() : '';
    const label = suppliedLabel || `CPA ${new URL(baseUrl).host}`;
    const rawProfiles = await orca.settings.get('profiles');
    if (typeof rawProfiles !== 'string') throw new Error('Connection profiles could not be loaded.');
    const current = parseProfiles(rawProfiles);
    const next = parseProfiles(serializeProfiles([...current.filter(profile => profile.id !== id), { id, label, transport: 'direct', baseUrl, revision: '' }]));
    const profile = next.find(entry => entry.id === id);
    if (!profile || profile.transport !== 'direct') throw new Error('Direct connection profile is invalid.');
    let key: string | null = typeof value.apiKey === 'string' ? value.apiKey.trim() : null;
    if (key && (key.length > 8192 || /[\x00-\x1f\x7f]/.test(key))) throw new Error('Management API key is invalid.');
    return { value, id, label, baseUrl, next, profile, slot: directSecretKey(profile), key };
  };
  handle('usage.testDirect', async (input, { signal }) => {
    const draft = await resolveDirectDraft(input);
    const key = draft.key || await orca.secrets.get(draft.slot);
    if (!key) throw new Error(directErrorMessage(new DirectFailure('missing-key')));
    try {
      const result = await testDirectConnection(draft.profile.baseUrl, key, signal);
      return { connected: true, accountCount: result.accountCount, message: `Connected (${result.accountCount} credentials).` };
    } catch (caught) {
      const message = caught instanceof DirectFailure ? directErrorMessage(caught) : 'CPA connection test failed.';
      return { connected: false, message };
    }
  });
  handle('usage.configureDirect', async (input, { signal }) => {
    const draft = await resolveDirectDraft(input);
    const protection = await orca.host.call('secrets.protection', {});
    if (protection.status !== 'os-keyring') throw new Error(directErrorMessage(new DirectFailure('secret-protection')));
    let key = draft.key;
    if (key) await orca.secrets.set(draft.slot, key);
    else key = await orca.secrets.get(draft.slot);
    if (!key) throw new Error(directErrorMessage(new DirectFailure('missing-key')));
    await orca.settings.set('profiles', serializeProfiles(draft.next));
    controller.replaceProfiles(draft.next);
    if (draft.value.saveOnly === true) {
      return { saved: true, id: draft.id, label: draft.label, message: 'Connection saved.' };
    }
    try {
      const result = await testDirectConnection(draft.profile.baseUrl, key, signal);
      return { saved: true, connected: true, id: draft.id, label: draft.label, accountCount: result.accountCount, message: 'CPA connection succeeded.' };
    } catch (caught) {
      const message = caught instanceof DirectFailure ? directErrorMessage(caught) : 'CPA connection test failed.';
      return { saved: true, connected: false, id: draft.id, label: draft.label, message };
    }
  });
  handle('usage.deleteDirect', async input => {
    const id = params(input).id;
    if (typeof id !== 'string' || !id) throw new Error('Connection profile id is required.');
    const rawProfiles = await orca.settings.get('profiles');
    if (typeof rawProfiles !== 'string') throw new Error('Connection profiles could not be loaded.');
    const current = parseProfiles(rawProfiles);
    const removed = current.find(profile => profile.id === id);
    if (!removed || removed.transport !== 'direct') throw new Error('Only Direct CPA profiles can be removed here.');
    try { await orca.secrets.delete(directSecretKey(removed)); } catch { /* Best-effort secret cleanup. */ }
    const next = current.filter(profile => profile.id !== id);
    await orca.settings.set('profiles', serializeProfiles(next));
    controller.replaceProfiles(next);
    return controller.view();
  });
  const openForProvider = async (provider?: 'codex' | 'claude' | 'antigravity') => {
    if (provider) {
      pendingProvider = provider;
      pendingProviderAt = Date.now();
      orca.panels.post('usage.provider', { provider });
    }
    try {
      return await openUsagePanel(message => orca.log(message), cliPathOverride, notify);
    } catch (error) {
      pendingProvider = null;
      throw error;
    }
  };
  orca.commands.register('usage.open', () => openForProvider());
  orca.commands.register('usage.openCodex', () => openForProvider('codex'));
  orca.commands.register('usage.openClaude', () => openForProvider('claude'));
  orca.commands.register('usage.openAntigravity', () => openForProvider('antigravity'));
  const settingsUnsubscribe = orca.settings.onDidChange(async ({ key }) => {
    if (key === 'orcaPath') {
      const value = await orca.settings.get('orcaPath');
      cliPathOverride = typeof value === 'string' && value.trim() ? value : undefined;
      return;
    }
    if (key !== 'profiles') return;
    try { controller.replaceProfiles(parseProfiles(await orca.settings.get('profiles'))); }
    catch (caught) { controller.replaceProfiles([], caught instanceof Error ? caught.message : 'Invalid profiles'); }
  });
  const timer = setInterval(() => {
    const now = Date.now();
    const active = now - lastPanelActivityAt <= IDLE_POLL_MS;
    const interval = active ? ACTIVE_POLL_MS : IDLE_POLL_MS;
    if (now - lastBackgroundPollAt < interval) return;
    lastBackgroundPollAt = now;
    void controller.refresh(false, false);
    update();
  }, ACTIVE_POLL_MS);
  timer.unref();
  cleanup = () => { clearInterval(timer); unsubscribe(); settingsUnsubscribe.dispose(); controller.dispose(); };
  update();
  // A new install waits for explicit host selection. Restarts resume only that host.
  if (controller.view().selectedHost) void controller.refresh();
}

export function deactivate() { cleanup?.(); cleanup = undefined; }
