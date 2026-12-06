import { expect, type Page } from '@playwright/test';

export async function fixture(page: Page, theme = 'dark') {
  await page.addInitScript(({ theme }) => {
    const host = window as unknown as Record<string, any>;
    const now = Date.now();
    const accounts: any[] = Array.from({ length: 20 }, (_, i) => ({
      key: `entry-${i}`, identity: { authIndex: `index-${i}`, name: `credential-${i}.json` },
      name: `credential-${i}.json`, email: i === 0 ? '<img src=x onerror="window.pwned=true">' : `account-${i}@example.test`,
      provider: i < 12 ? 'codex' : 'claude', disabled: false, available: true, status: 'active',
      requiresSignIn: false, quotaBlocked: false, unavailable: false, priority: 10, plan: 'Pro 200', credits: null,
      windows: [{ label: 'Weekly', usedPercent: 21, resetAt: now + 259200000, observedAt: now, minutes: 10080 }],
      modelWindows: [], cooldowns: [], recent: [],
    }));
    let view: any = {
      version: 1, profiles: [{ id: 'local', label: 'Local', revision: 'rev-local', transport: 'local' }, { id: 'remote', label: 'Remote CPA', revision: 'rev-remote', transport: 'direct', baseUrl: 'https://cpa.example.test' }],
      selectedHost: 'local', snapshot: { profileId: 'local', revision: 'rev-local', snapshotId: 'snapshot', accounts, observedAt: now, error: null as string | null, rejected: false, fresh: true, pending: 0 },
      preferences: { mode: 'compact', includeLocal: false, selected: {} as Record<string, string> }, unresolved: [],
    };
    const listeners = new Map<string, ((payload: unknown) => void)[]>();
    const emit = (name: string, payload: unknown) => {
      for (const callback of listeners.get(name) ?? []) callback(strict(payload));
    };
    const strict = (value: any): any => {
      if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      if (!value || typeof value !== 'object') throw new Error('Mock bridge rejected non-JSON value');
      for (const child of Array.isArray(value) ? value : Object.values(value)) strict(child);
      return structuredClone(value);
    };
    host.requests = [];
    host.toggleOutcome = 'confirmed';
    host.togglePending = false;
    host.orca = { plugin: {
      on: (name: string, callback: (payload: unknown) => void) => {
        const list = listeners.get(name) ?? [];
        list.push(callback);
        listeners.set(name, list);
      },
      request: async (name: string, input: any = null) => {
        strict(input);
        host.requests.push({ name, input });
        if (name === 'usage.testDirect') {
          if (host.failDirectConfig) return strict({ connected: false, message: 'Connection test failed' });
          return strict({ connected: true, accountCount: 2, message: 'Connected (2 credentials).' });
        }
        if (name === 'usage.configureDirect') {
          if (host.failDirectConfig && input?.saveOnly !== true) throw new Error('Connection test failed');
          const id = input.id || '123e4567-e89b-12d3-a456-426614174000';
          const baseUrl = input.baseUrl || 'http://127.0.0.1:8317';
          const label = input.label || `CPA ${new URL(baseUrl).host}`;
          view.profiles = [...view.profiles.filter((profile: any) => profile.id !== id), { id, label, revision: `rev-${id}`, transport: 'direct', baseUrl }];
          return strict({ saved: true, ...(input?.saveOnly === true ? {} : { connected: true, accountCount: 2 }), id, label, message: input?.saveOnly === true ? 'Connection saved.' : 'CPA connection succeeded.' });
        }
        if (name === 'usage.deleteDirect') {
          view.profiles = view.profiles.filter((profile: any) => profile.id !== input.id);
          if (view.selectedHost === input.id) view.selectedHost = view.profiles[0]?.id ?? null;
        }
        if (name === 'usage.mode') view.preferences.mode = input.mode;
        if (name === 'usage.includeLocal') view.preferences.includeLocal = Boolean(input?.includeLocal);
        if (name === 'usage.selectHost') {
          if (host.rejectHost) throw new Error('Host selection failed');
          view.selectedHost = input.id;
          view.snapshot.profileId = input.id; view.snapshot.revision = `rev-${input.id}`;
          view.snapshot.accounts = accounts.map((a: any) => ({ ...a, email: `remote-${a.key}@example.test` }));
        }
        if (name === 'usage.details') {
          host.detailsWaiting = true;
          if (host.queueDetails) await new Promise<void>((resolve, reject) => { (host.detailsQueue ??= []).push({ resolve, reject }); });
          if (host.holdDetails) await new Promise<void>(resolve => { host.releaseDetails = resolve; });
          if (host.rejectDetails) throw new Error('Old host request cancelled');
          host.detailsWaiting = false;
        }
        if (name === 'usage.redeemResetCredit') {
          const account = view.snapshot.accounts.find((a: any) => a.key === input.key);
          const outcome = host.redeemOutcome ?? 'reset';
          if (account && (outcome === 'reset' || outcome === 'already_redeemed')) {
            const currentAvail = Number(account.rich?.resetEntitlements?.available ?? 0);
            const nextAvail = outcome === 'reset' ? Math.max(0, currentAvail - 1) : currentAvail;
            account.rich = {
              ...(account.rich ?? {}),
              windows: [{ id: 'five_hour', label: '5 hours', usedPercent: 0, resetAt: Date.now() + 18_000_000, observedAt: Date.now(), minutes: 300 }],
              observedAt: Date.now(),
              resetEntitlements: {
                ...(account.rich?.resetEntitlements ?? { applicable: 0, expiresAt: [] }),
                available: nextAvail,
                nextCreditId: nextAvail > 0 ? 'reset-2' : null,
              },
            };
          }
          view.version++;
          return strict({
            ...view,
            redeemOutcome: outcome,
            ...(host.redeemWarning ? { redeemWarning: host.redeemWarning } : {}),
          });
        }
        if (name === 'usage.refresh' && host.holdRefresh) await new Promise<void>(resolve => { host.releaseRefresh = resolve; });
        if (name === 'usage.refreshPool' && host.holdRefresh) await new Promise<void>(resolve => { host.releaseRefresh = resolve; });
        if (name === 'usage.toggle') {
          host.togglePending = true;
          await new Promise<void>(resolve => { host.resolveToggle = resolve; });
          if (host.toggleOutcome === 'error') throw new Error('<img src=x onerror="window.pwned=true"> rejected');
          const account = view.snapshot.accounts.find((a: any) => a.key === input.key)!;
          if (host.toggleOutcome === 'unconfirmed') { account.mutation = 'unconfirmed'; account.mutationDisabled = input.disabled; }
          else if (host.toggleOutcome === 'not_applied') { account.mutationError = 'Could not change Enabled. Try again.'; }
          else { account.disabled = input.disabled; account.available = !input.disabled; }
          host.togglePending = false;
        }
        view.version++;
        return strict(view);
      },
    } };
    host.emit = emit;
    host.patchAccount = (key: string, patch: any) => { Object.assign(view.snapshot.accounts.find((a: any) => a.key === key)!, patch); view.version++; emit('usage.changed', view); };
    host.push = (patch: any) => { view = { ...view, ...patch, version: view.version + 1 }; emit('usage.changed', view); };
    document.addEventListener('DOMContentLoaded', () => {
      document.documentElement.className = theme;
      const tokens = theme === 'light' ? {
        background: '#ffffff', foreground: '#25252a', muted: '#f4f4f5', 'muted-foreground': '#666670', card: '#fafafa', border: '#dedee3', secondary: '#f4f4f5', primary: '#52525b', ring: '#71717a',
      } : { background: '#18181b', foreground: '#ededf1', muted: '#27272a', 'muted-foreground': '#a1a1aa', card: '#202024', border: '#38383d', secondary: '#27272a', primary: '#a1a1aa', ring: '#a1a1aa' };
      for (const [key, value] of Object.entries(tokens)) document.documentElement.style.setProperty(`--orca-${key}`, value);
    });
  }, { theme });
  await page.goto('/');
  await expect(page.getByRole('tab', { name: 'Forecast', exact: true })).toHaveAttribute('aria-selected', 'true');
}

