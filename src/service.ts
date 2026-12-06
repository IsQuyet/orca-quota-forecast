import { OperationFailure, failureDiagnostic, failureMessage } from './failure.ts';
import { randomUUID } from 'node:crypto';
import { isFresh } from './summary.ts';
import { parseProfiles } from './profiles.ts';
import type { Account, CollectorRequest, CollectorResult, Identity, Preferences, Profile, Rich, Snapshot, Store, Transport, View } from './types.ts';

const IDLE_QUOTA_CACHE_MS = 180_000;
const FALLBACK_LOCAL_PROFILE = parseProfiles(JSON.stringify([{ id: 'local', label: 'Local', transport: 'local' }]))[0]!;

interface Pending { key: string; identity: Identity; disabled: boolean; phase: 'pending' | 'unconfirmed' }
interface Journal { profile: Profile; rejected: boolean; pending: Pending[] }
export interface Target { profileId: string; revision: string; snapshotId: string; key: string }

function credentialState(accounts: Account[]): string {
  return JSON.stringify([...accounts].sort((a, b) => a.key.localeCompare(b.key)).map(account => ({
    key: account.key, identity: account.identity, provider: account.provider, email: account.email, name: account.name,
    status: account.status, disabled: account.disabled, available: account.available, requiresSignIn: account.requiresSignIn,
    quotaBlocked: account.quotaBlocked, unavailable: account.unavailable, priority: account.priority, cooldowns: account.cooldowns,
  })));
}

/** Merge updated rich metadata onto prior windows when a probe returns empty windows. */
function mergeRich(previous: Rich | undefined, next: Rich): Rich {
  return {
    ...next,
    windows: next.windows.length ? next.windows : previous?.windows ?? [],
    plan: next.plan ?? previous?.plan ?? null,
    credits: next.credits ?? previous?.credits ?? null,
    resetEntitlements: next.resetEntitlements ?? previous?.resetEntitlements ?? null,
    observedAt: next.windows.length ? next.observedAt : previous?.observedAt ?? next.observedAt,
  };
}

class Connection {
  snapshotId = randomUUID();
  accounts: Account[] = [];
  observedAt: number | null = null;
  error?: string;
  retryAt = 0;
  mutationErrors = new Map<string, { identity: Identity; message: string }>();
  rich = new Map<string, { value: Rich; fetchedAt: number }>();
  epoch = 0;
  private tail: Promise<unknown> = Promise.resolve();
  private depth = 0;
  private current?: { operation: string; controller: AbortController };
  read?: Promise<void>;
  quotaRead?: Promise<void>;
  readSucceeded = false;
  readState: Snapshot['readState'] = 'idle';
  readingCount = 0;
  loadingDetails = new Map<string, number>();

  readonly journal: Journal;
  constructor(journal: Journal) { this.journal = journal; }

  enqueue<T>(operation: string, task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.depth >= 8) return Promise.reject(new Error('Host request queue is full'));
    this.depth++;
    const epoch = this.epoch;
    const result = this.tail.then(async () => {
      if (this.journal.rejected) throw new Error('Management authentication rejected; use Retry authentication once');
      if (epoch !== this.epoch) throw new Error('Request cancelled');
      const controller = new AbortController();
      this.current = { operation, controller };
      try { return await task(controller.signal); }
      finally { this.current = undefined; }
    });
    this.tail = result.catch(() => {}).finally(() => { this.depth--; });
    return result;
  }

  cancelReads() {
    this.epoch++;
    this.snapshotId = randomUUID();
    if (this.current && this.current.operation !== 'toggle') this.current.controller.abort();
  }
}

export class Controller {
  private profiles: Profile[];
  private selectedId: string | null = null;
  private connections = new Map<string, Connection>();
  private journals: Record<string, Journal> = {};
  private preferences: Preferences = { mode: 'compact', includeLocal: false };
  private persistTail: Promise<unknown> = Promise.resolve();
  private listeners = new Set<() => void>();
  configurationError?: string;
  private version = 0;

  private store: Store;
  private transport: Transport;
  private log: (message: string) => void;
  constructor(profiles: Profile[], store: Store, transport: Transport, log: (message: string) => void = () => {}) {
    this.profiles = profiles; this.store = store; this.transport = transport; this.log = log;
  }

  async initialize() {
    const saved = await this.store.get('connections');
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      for (const [revision, input] of Object.entries(saved)) {
        try {
          const journal = input as Journal;
          const { revision: _old, ...profile } = journal.profile;
          const verified = parseProfiles(JSON.stringify([profile]))[0]!;
          if (verified.revision !== revision || !Array.isArray(journal.pending) || typeof journal.rejected !== 'boolean') continue;
          this.journals[revision] = { profile: verified, rejected: journal.rejected, pending: journal.pending };
        } catch { /* Ignore unsupported stored versions without changing remote state. */ }
      }
    }
    const selected = await this.store.get('selectedHost');
    if (typeof selected === 'string' && this.profiles.some(p => p.id === selected)) this.selectedId = selected;
    const preferences = await this.store.get('preferences');
    if (preferences && typeof preferences === 'object') {
      const value = preferences as Preferences;
      this.preferences.mode = value.mode === 'detailed' ? 'detailed' : 'compact';
      this.preferences.includeLocal = value.includeLocal === true;
    }
    const cached = await this.store.get('cachedSnapshots');
    if (cached && typeof cached === 'object' && !Array.isArray(cached)) {
      const knownRevisions = new Set([
        ...this.profiles.map(p => p.revision),
        ...Object.keys(this.journals),
        this.localProfile().revision,
      ]);
      for (const [revision, raw] of Object.entries(cached)) {
        if (!knownRevisions.has(revision) || !raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const entry = raw as { accounts?: unknown; observedAt?: unknown; rich?: unknown };
        if (!Array.isArray(entry.accounts)) continue;
        const profile = this.profiles.find(p => p.revision === revision)
          ?? this.journals[revision]?.profile
          ?? (revision === this.localProfile().revision ? this.localProfile() : undefined);
        if (!profile) continue;
        const conn = this.connection(profile);
        conn.accounts = structuredClone(entry.accounts) as Account[];
        conn.observedAt = typeof entry.observedAt === 'number' && Number.isFinite(entry.observedAt) ? entry.observedAt : null;
        if (Array.isArray(entry.rich)) {
          for (const item of entry.rich) {
            if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== 'string') continue;
            const richEntry = item[1] as { value?: unknown; fetchedAt?: unknown };
            if (!richEntry || typeof richEntry !== 'object' || typeof richEntry.fetchedAt !== 'number' || !Number.isFinite(richEntry.fetchedAt)) continue;
            const value = richEntry.value as Rich | undefined;
            if (!value || typeof value !== 'object' || !Array.isArray(value.windows)) continue;
            conn.rich.set(item[0], { value: structuredClone(value), fetchedAt: richEntry.fetchedAt });
          }
        }
      }
    }
  }

  onChange(listener: () => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private changed() { this.version++; for (const listener of this.listeners) listener(); }
  private persist() {
    const copy = structuredClone(this.journals);
    const result = this.persistTail.then(() => this.store.set('connections', copy)).catch(() => { throw new OperationFailure('storage'); });
    this.persistTail = result.catch(() => {});
    return result;
  }
  private persistCache() {
    const knownRevisions = new Set([...this.profiles.map(p => p.revision), this.localProfile().revision]);
    const copy: Record<string, { accounts: Account[]; observedAt: number | null; rich: [string, { value: Rich; fetchedAt: number }][] }> = {};
    for (const [revision, conn] of this.connections) {
      if (!knownRevisions.has(revision) || (!conn.accounts.length && conn.observedAt === null)) continue;
      copy[revision] = {
        accounts: structuredClone(conn.accounts),
        observedAt: conn.observedAt,
        rich: structuredClone([...conn.rich.entries()]),
      };
    }
    this.persistTail = this.persistTail.then(() => this.store.set('cachedSnapshots', copy)).catch(() => {});
  }

  private report(operation: 'read' | 'rich', stage: 'queue' | 'transport' | 'apply' | 'reconcile' | 'rich', error: unknown, started: number) {
    try { this.log(failureDiagnostic(operation, stage, error, started)); } catch { /* Diagnostics must not change request outcomes. */ }
  }

  private connection(profile: Profile): Connection {
    let result = this.connections.get(profile.revision);
    if (!result) {
      const journal = this.journals[profile.revision] ?? { profile: structuredClone(profile), rejected: false, pending: [] };
      this.journals[profile.revision] = journal;
      result = new Connection(journal);
      this.connections.set(profile.revision, result);
    }
    return result;
  }
  private selected(): Connection | null {
    const profile = this.profiles.find(p => p.id === this.selectedId);
    return profile ? this.connection(profile) : null;
  }
  private localProfile(): Profile {
    return this.profiles.find(p => p.transport === 'local') ?? FALLBACK_LOCAL_PROFILE;
  }
  private async readLocalConnection(ordered = false) {
    const local = this.connection(this.localProfile());
    if (local.read && !ordered) { await local.read; return; }
    const epoch = local.epoch;
    const run = local.enqueue('read', async signal => {
      const started = Date.now();
      try {
        const result = await this.transport({ profile: local.journal.profile, operation: 'read' }, signal);
        await this.apply(local, result, epoch);
      } catch (error) {
        this.report('read', 'transport', error, started);
        if (epoch === local.epoch) {
          local.error = failureMessage(error) ?? 'Could not read local Orca accounts.';
          this.changed();
        }
      }
    }).catch(() => {}).finally(() => {
      if (local.read === run) local.read = undefined;
    });
    if (!ordered) local.read = run;
    await run;
  }
  private snapshot(connection: Connection): Snapshot {
    const journal = connection.journal;
    const directAccounts = connection.accounts.map(account => {
      const pending = journal.pending.find(x => x.key === account.key && x.identity.name === account.identity.name && x.identity.authIndex === account.identity.authIndex);
      const failure = connection.mutationErrors.get(account.key);
      const mutationError = failure?.identity.name === account.identity.name && failure?.identity.authIndex === account.identity.authIndex ? failure.message : null;
      return { ...account, ...(mutationError ? { mutationError } : {}), ...(connection.rich.has(account.key) ? { rich: connection.rich.get(account.key)!.value } : {}), ...(pending ? { mutation: pending.phase, mutationDisabled: pending.disabled } : {}) };
    });
    const overlayLocal = journal.profile.transport === 'direct' && this.preferences.includeLocal === true;
    const localConn = overlayLocal ? this.connections.get(this.localProfile().revision) : undefined;
    const localAccounts: Account[] = localConn ? localConn.accounts.map(account => ({
      ...account,
      key: `local:${account.key}`,
      readOnly: true,
      sourceLabel: 'Local',
    })) : [];
    const snapshot: Snapshot = {
      profileId: journal.profile.id, revision: journal.profile.revision, snapshotId: connection.snapshotId,
      accounts: [...directAccounts, ...localAccounts],
      readState: connection.readState, loadingDetails: [...connection.loadingDetails.keys()],
      observedAt: connection.observedAt,
      ...(connection.error === undefined ? {} : { error: connection.error }),
      ...(overlayLocal && localConn?.error !== undefined ? { localWarning: localConn.error } : {}),
      rejected: journal.rejected, pending: journal.pending.length, fresh: false,
    };
    snapshot.fresh = isFresh(snapshot);
    return snapshot;
  }
  view(): View {
    return structuredClone({ version: this.version, profiles: this.profiles.map(profile => ({ id: profile.id, label: profile.label, revision: profile.revision, transport: profile.transport,
      ...(profile.transport === 'direct' ? { baseUrl: profile.baseUrl } : {}) })), selectedHost: this.selectedId,
      snapshot: this.selected() ? this.snapshot(this.selected()!) : null, preferences: this.preferences, ...(this.configurationError === undefined ? {} : { configurationError: this.configurationError }),
      unresolved: Object.values(this.journals).filter(j => j.pending.length).map(j => ({ revision: j.profile.revision, label: j.profile.label, count: j.pending.length })),
    });
  }

  async select(id: unknown) {
    if (typeof id !== 'string' || !this.profiles.some(p => p.id === id)) throw new Error('Unknown host');
    if (this.selectedId !== id) this.selected()?.cancelReads();
    this.selectedId = id;
    await this.store.set('selectedHost', id);
    this.changed();
    await this.refresh();
    return this.view();
  }

  replaceProfiles(profiles: Profile[], error?: string) {
    this.selected()?.cancelReads();
    this.profiles = profiles;
    this.configurationError = error;
    if (!profiles.some(p => p.id === this.selectedId)) this.selectedId = null;
    this.changed();
  }

  private assertTarget(target: Target): { connection: Connection; account: Account } {
    const connection = this.selected();
    if (!connection || !target || target.profileId !== this.selectedId || target.revision !== connection.journal.profile.revision) {
      throw new Error('Selected host changed; refresh before acting');
    }
    const account = connection.accounts.find(a => a.key === target.key);
    if (!account) throw new Error('Account no longer exists on this host');
    if (!account.identity.name || !account.identity.authIndex) throw new Error('Credential has no authoritative identity');
    return { connection, account };
  }

  private async apply(connection: Connection, result: CollectorResult, expectedEpoch?: number) {
    if (result.authRejected) {
      connection.journal.rejected = true;
      connection.cancelReads();
      connection.error = 'Management authentication rejected; automatic requests stopped';
      await this.persist();
      this.changed();
      return;
    }
    if (expectedEpoch !== undefined && expectedEpoch !== connection.epoch) return;
    if (result.error) {
      connection.error = result.error;
      connection.retryAt = result.retryAt ?? 0;
      this.changed();
      return;
    }
    const accounts = result.accounts ?? [];
    // Quota observations do not replace the authoritative credential state.
    if (credentialState(accounts) !== credentialState(connection.accounts)) {
      connection.snapshotId = randomUUID();
      connection.mutationErrors.clear();
    }
    connection.accounts = accounts;
    connection.observedAt = result.observedAt ?? null;
    connection.error = undefined;
    connection.retryAt = 0;
    this.persistCache();
    this.changed();
  }

  private async reconcileFromSnapshot(connection: Connection) {
    if (connection.error || connection.journal.rejected) return;
    const before = connection.journal.pending.length;
    connection.journal.pending = connection.journal.pending.filter(pending => {
      const entry = connection.accounts.find(a => a.key === pending.key);
      return !entry || typeof entry.disabled !== 'boolean';
    });
    if (before !== connection.journal.pending.length) { await this.persist(); this.changed(); }
  }

  /** Execute a bounded quota-batch probe for the given accounts on a connection. */
  private async runQuotaBatch(connection: Connection, pending: Account[], trackQuotaRead = false) {
    if (!pending.length) return;
    const epoch = connection.epoch;
    for (const account of pending) connection.loadingDetails.set(account.key, (connection.loadingDetails.get(account.key) ?? 0) + 1);
    this.changed();
    const queuedAt = Date.now();
    const request = connection.enqueue('rich-batch', async signal => {
      const started = Date.now(); let stage: 'transport' | 'apply' | 'rich' = 'transport';
      try {
        const result = await this.transport({ profile: connection.journal.profile, operation: 'quota-batch', identities: pending.map(account => account.identity) }, signal);
        stage = 'apply'; await this.apply(connection, result, epoch);
        if (result.quotaObservations && epoch === connection.epoch && !connection.journal.rejected) {
          stage = 'rich';
          for (const observation of result.quotaObservations) {
            const account = connection.accounts.find(item => item.identity.name === observation.identity.name && item.identity.authIndex === observation.identity.authIndex);
            if (!account) continue;
            connection.rich.set(account.key, { value: mergeRich(connection.rich.get(account.key)?.value, observation.rich), fetchedAt: Date.now() });
          }
          this.persistCache();
          this.changed();
        }
      } catch (error) {
        this.report('rich', stage, error, started);
        if (epoch === connection.epoch && !connection.journal.rejected) { connection.error = failureMessage(error) ?? 'Could not refresh account quotas.'; this.changed(); }
      }
    }).catch(error => { this.report('rich', 'queue', error, queuedAt); });
    if (trackQuotaRead) connection.quotaRead = request;
    try { await request; }
    finally {
      if (trackQuotaRead && connection.quotaRead === request) connection.quotaRead = undefined;
      for (const account of pending) {
        const count = (connection.loadingDetails.get(account.key) ?? 1) - 1;
        if (count) connection.loadingDetails.set(account.key, count); else connection.loadingDetails.delete(account.key);
      }
      this.changed();
    }
  }

  private async refreshQuotas(connection: Connection, force = false, bypassCache = force) {
    if (connection.journal.rejected) return;
    if (connection.quotaRead) { await connection.quotaRead; return; }
    const now = Date.now();
    const accounts = connection.accounts.filter(account => account.disabled !== true && (account.provider === 'codex' || account.provider === 'claude' || account.provider === 'antigravity'));
    const pending = accounts.filter(account => {
      const cached = connection.rich.get(account.key);
      if (!cached || force) return true;
      if (now < (cached.value.retryAt ?? 0)) return false;
      return bypassCache || now >= cached.fetchedAt + IDLE_QUOTA_CACHE_MS;
    });
    await this.runQuotaBatch(connection, pending, true);
  }

  async refresh(ordered = false, bypassCache = ordered) {
    const connection = this.selected();
    if (!connection || connection.journal.rejected) return this.view();
    if (!ordered && Date.now() < connection.retryAt) return this.view();
    const overlayLocal = connection.journal.profile.transport === 'direct' && this.preferences.includeLocal === true;
    const localSync = overlayLocal ? this.readLocalConnection(ordered) : Promise.resolve();
    if (!connection.read || ordered) {
      const epoch = connection.epoch;
      connection.readSucceeded = false;
      connection.readState = 'loading'; connection.readingCount++;
      const queuedAt = Date.now();
      const read = connection.enqueue('read', async signal => {
        const started = Date.now(); let stage: 'transport' | 'apply' | 'reconcile' = 'transport';
        try {
          const result = await this.transport({ profile: connection.journal.profile, operation: 'read' }, signal);
          const successfulRead = !result.error && !result.authRejected && Array.isArray(result.accounts);
          stage = 'apply'; await this.apply(connection, result, epoch);
          stage = 'reconcile'; if (epoch === connection.epoch) await this.reconcileFromSnapshot(connection);
          connection.readSucceeded = successfulRead;
        } catch (error) {
          this.report('read', stage, error, started);
          if (epoch === connection.epoch) { connection.error = failureMessage(error) ?? 'Host transport unavailable; last data is stale'; this.changed(); }
        }
      }).catch(error => {
        this.report('read', 'queue', error, queuedAt);
        if (epoch === connection.epoch && !connection.journal.rejected) connection.error = 'Could not start account refresh. Try again.';
      }).finally(() => {
        if (connection.read === read) connection.read = undefined;
        connection.readingCount--; connection.readState = connection.readingCount ? 'loading' : 'settled'; this.changed();
      });
      if (!ordered) connection.read = read;
      this.changed();
      await read;
      if (epoch === connection.epoch && connection.readSucceeded) await this.refreshQuotas(connection, ordered, bypassCache);
      await localSync;
      return this.view();
    }
    const epoch = connection.epoch;
    await connection.read;
    if (epoch === connection.epoch && connection.readSucceeded) await this.refreshQuotas(connection, ordered, bypassCache);
    await localSync;
    return this.view();
  }

  async refreshAccounts(input: { profileId?: unknown; revision?: unknown; keys?: unknown }) {
    const connection = this.selected();
    if (!connection || input?.profileId !== this.selectedId || input?.revision !== connection.journal.profile.revision) {
      throw new Error('Selected host changed; refresh before acting');
    }
    if (connection.journal.rejected) throw new Error('Management authentication rejected; use Retry authentication once');
    if (!Array.isArray(input?.keys)) throw new Error('Account keys are required');
    const requested = [...new Set(input.keys.filter((k): k is string => typeof k === 'string' && k.length > 0))].slice(0, 200);
    if (!requested.length) return this.view();

    const isDirectHost = connection.journal.profile.transport === 'direct';
    const wantsLocal = requested.some(key => key.startsWith('local:') || !isDirectHost);
    const directKeys = isDirectHost ? new Set(requested.filter(key => !key.startsWith('local:'))) : new Set<string>();
    const pending = connection.accounts.filter(account =>
      directKeys.has(account.key) && account.disabled !== true
      && (account.provider === 'codex' || account.provider === 'claude' || account.provider === 'antigravity'),
    );

    const localTask = wantsLocal
      ? (isDirectHost ? this.readLocalConnection(true) : this.refresh(true))
      : Promise.resolve();

    await this.runQuotaBatch(connection, pending, false);
    await localTask;
    return this.view();
  }

  async details(target: Target, callerSignal?: AbortSignal, force = false) {
    if (callerSignal?.aborted) throw new Error('Request cancelled');
    const { connection, account } = this.assertTarget(target);
    const initialIdentity = { ...account.identity };
    if (force && connection.loadingDetails.has(account.key)) return this.view();
    const cached = connection.rich.get(account.key);
    if (cached && !force && (Date.now() < (cached.value.retryAt ?? 0) || Date.now() < cached.fetchedAt + IDLE_QUOTA_CACHE_MS)) return this.view();
    const epoch = connection.epoch;
    connection.loadingDetails.set(account.key, (connection.loadingDetails.get(account.key) ?? 0) + 1);
    this.changed();
    try { await connection.enqueue('rich', async signal => {
      if (callerSignal?.aborted) throw new Error('Request cancelled');
      const currentTarget = this.assertTarget(target);
      if (currentTarget.account.identity.name !== initialIdentity.name || currentTarget.account.identity.authIndex !== initialIdentity.authIndex) {
        throw new Error('Credential identity changed; refresh before acting');
      }
      const current = connection.rich.get(account.key);
      if (current && !force && (Date.now() < (current.value.retryAt ?? 0) || Date.now() < current.fetchedAt + IDLE_QUOTA_CACHE_MS)) return;
      const started = Date.now(); let stage: 'transport' | 'apply' | 'rich' = 'transport';
      try {
        const result = await this.transport({ profile: connection.journal.profile, operation: 'rich', identity: account.identity }, callerSignal ? AbortSignal.any([signal, callerSignal]) : signal);
        stage = 'apply'; await this.apply(connection, result, epoch);
        stage = 'rich';
        if (result.rich && epoch === connection.epoch && !connection.journal.rejected) {
          connection.rich.set(account.key, { value: mergeRich(connection.rich.get(account.key)?.value, result.rich), fetchedAt: Date.now() });
          this.persistCache();
          this.changed();
        }
      } catch (error) {
        this.report('rich', stage, error, started);
        if (epoch === connection.epoch && !callerSignal?.aborted && !connection.journal.rejected) {
          if (stage === 'rich') {
            connection.rich.set(account.key, {
              value: mergeRich(connection.rich.get(account.key)?.value, { windows: [], observedAt: Date.now(), error: failureMessage(error) ?? 'Could not read this credential quota.' }),
              fetchedAt: Date.now(),
            });
          } else {
            connection.error = failureMessage(error) ?? 'Host transport unavailable; last data is stale';
          }
          this.changed();
        }
      }
    }); } finally {
      const remaining = (connection.loadingDetails.get(account.key) ?? 1) - 1;
      if (remaining) connection.loadingDetails.set(account.key, remaining); else connection.loadingDetails.delete(account.key);
      this.changed();
    }
    return this.view();
  }

  /** Redeem one Codex reset credit on a Direct CPA credential and refresh its quota. */
  async redeemResetCredit(target: Target & { creditId?: unknown }, callerSignal?: AbortSignal) {
    if (callerSignal?.aborted) throw new Error('Request cancelled');
    const initial = this.assertTarget(target);
    if (initial.connection.journal.profile.transport !== 'direct') {
      throw new Error('Reset credits can only be redeemed on Direct CPA credentials.');
    }
    if (initial.account.provider !== 'codex') {
      throw new Error('Reset credits are only supported on Codex credentials.');
    }
    if (typeof target.creditId !== 'string' || !target.creditId.trim()) {
      throw new Error('No available reset credit found on this credential.');
    }
    const creditId = target.creditId.trim();
    const initialIdentity = { ...initial.account.identity };
    const epoch = initial.connection.epoch;
    let redeemOutcome: CollectorResult['redeemOutcome'];
    let redeemWarning: string | undefined;
    initial.connection.loadingDetails.set(initial.account.key, (initial.connection.loadingDetails.get(initial.account.key) ?? 0) + 1);
    this.changed();
    try {
      await initial.connection.enqueue('rich', async signal => {
        if (callerSignal?.aborted) throw new Error('Request cancelled');
        const { connection, account } = this.assertTarget(target);
        if (account.identity.name !== initialIdentity.name || account.identity.authIndex !== initialIdentity.authIndex) {
          throw new Error('Credential identity changed; refresh before acting');
        }
        const combinedSignal = callerSignal ? AbortSignal.any([signal, callerSignal]) : signal;
        const result = await this.transport({
          profile: connection.journal.profile,
          operation: 'redeem',
          identity: account.identity,
          creditId,
        }, combinedSignal);
        await this.apply(connection, result, epoch);
        if (result.error && epoch === connection.epoch && !connection.journal.rejected) {
          throw new Error(result.error);
        }
        if (result.rich && epoch === connection.epoch && !connection.journal.rejected) {
          connection.rich.set(account.key, { value: mergeRich(connection.rich.get(account.key)?.value, result.rich), fetchedAt: Date.now() });
          this.persistCache();
          this.changed();
        }
        redeemOutcome = result.redeemOutcome;
        redeemWarning = result.redeemWarning;
      });
    } finally {
      const remaining = (initial.connection.loadingDetails.get(initial.account.key) ?? 1) - 1;
      if (remaining) initial.connection.loadingDetails.set(initial.account.key, remaining); else initial.connection.loadingDetails.delete(initial.account.key);
      this.changed();
    }
    return { ...this.view(), ...(redeemOutcome ? { redeemOutcome } : {}), ...(redeemWarning ? { redeemWarning } : {}) };
  }

  async toggle(target: Target & { disabled: boolean }, callerSignal?: AbortSignal) {
    if (callerSignal?.aborted) throw new Error('Request cancelled');
    if (typeof target?.disabled !== 'boolean') throw new Error('Enabled must be a boolean');
    const initial = this.assertTarget(target);
    const initialIdentity = { ...initial.account.identity };
    const epoch = initial.connection.epoch;
    if (initial.connection.journal.pending.some(p => p.key === target.key)) throw new Error('Enabled change already in progress');
    return initial.connection.enqueue('toggle', async () => {
      if (callerSignal?.aborted) throw new Error('Request cancelled');
      const { connection, account } = this.assertTarget(target);
      if (account.identity.name !== initialIdentity.name || account.identity.authIndex !== initialIdentity.authIndex) {
        throw new Error('Credential identity changed; refresh before acting');
      }
      if (connection.journal.pending.some(p => p.key === target.key)) throw new Error('Enabled change already in progress');
      const pending: Pending = { key: account.key, identity: structuredClone(account.identity), disabled: target.disabled, phase: 'pending' };
      connection.journal.pending.push(pending);
      connection.mutationErrors.delete(account.key);
      this.changed();
      let result: CollectorResult | undefined;
      const observedAt = connection.observedAt;
      try {
        if (callerSignal?.aborted || epoch !== connection.epoch) throw new Error('Request cancelled');
        result = await this.transport({ profile: connection.journal.profile, operation: 'toggle', identity: pending.identity, disabled: pending.disabled });
        await this.apply(connection, result.mutation === 'unconfirmed' ? { ...result, observedAt: observedAt ?? undefined } : result);
      } catch (error) {
        if (error instanceof Error && error.message === 'Request cancelled') {
          connection.journal.pending = connection.journal.pending.filter(p => p !== pending);
          this.changed();
          throw error;
        }
      }
      connection.journal.pending = connection.journal.pending.filter(p => p !== pending);
      if (result?.mutation === 'not_applied') {
        connection.mutationErrors.set(account.key, { identity: pending.identity, message: 'Could not change Enabled. Try again.' });
      } else if (result?.mutation !== 'confirmed') {
        connection.mutationErrors.set(account.key, { identity: pending.identity, message: 'Could not confirm Enabled change. Refresh to check.' });
      }
      await this.persist();
      this.changed();
      return this.view();
    });
  }

  async reconcile(revision: unknown) {
    if (typeof revision !== 'string' || !this.journals[revision]?.pending.length) throw new Error('No unresolved change for this connection');
    const connection = this.connection(this.journals[revision]!.profile);
    await connection.enqueue('read', async signal => {
      try {
        await this.apply(connection, await this.transport({ profile: connection.journal.profile, operation: 'read' }, signal));
        await this.reconcileFromSnapshot(connection);
      } catch { connection.error = 'Could not reconcile Enabled; no write was repeated'; }
      this.changed();
    });
    return this.view();
  }

  async retryAuthentication(revision: unknown) {
    const connection = this.selected();
    if (!connection || revision !== connection.journal.profile.revision || !connection.journal.rejected) throw new Error('Select the rejected connection before retrying authentication');
    connection.journal.rejected = false;
    await this.persist();
    await this.refresh();
    return this.view();
  }

  async setMode(mode: unknown) {
    if (mode !== 'compact' && mode !== 'detailed') throw new Error('Invalid display mode');
    this.preferences.mode = mode;
    await this.store.set('preferences', this.preferences);
    this.changed(); return this.view();
  }

  async setIncludeLocal(includeLocal: unknown) {
    if (typeof includeLocal !== 'boolean') throw new Error('Include local accounts must be a boolean');
    this.preferences.includeLocal = includeLocal;
    await this.store.set('preferences', this.preferences);
    if (includeLocal && this.selected()?.journal.profile.transport === 'direct') {
      await this.readLocalConnection(true);
    } else {
      this.changed();
    }
    return this.view();
  }

  dispose() { for (const connection of this.connections.values()) connection.cancelReads(); this.listeners.clear(); }
}
