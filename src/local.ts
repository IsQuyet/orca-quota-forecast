import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { OperationFailure } from './failure.ts';
import { discoverOrcaCli } from './orca/discovery.ts';
import type { Account, CollectorRequest, CollectorResult, Window } from './types.ts';

type JsonRecord = Record<string, unknown>;

const PROVIDERS = ['codex', 'claude', 'antigravity'] as const;
const MAX_OUTPUT = 1024 * 1024;
const TIMEOUT_MS = 15000;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanText(value: unknown, limit = 256): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  return cleaned ? cleaned.slice(0, limit) : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function timestampMs(value: unknown): number | null {
  const num = finiteNumber(value);
  if (num !== null && num > 0) return num > 1e12 ? num : num * 1000;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function normalizePlan(provider: 'codex' | 'claude' | 'antigravity', ...candidates: unknown[]): string | null {
  for (const raw of candidates) {
    const label = cleanText(raw, 80);
    if (!label) continue;
    const lower = label.toLowerCase();
    if (provider === 'codex') {
      const mapped = ({ pro: 'Pro 200', prolite: 'Pro 100', promax: 'Pro 500', plus: 'Plus', team: 'Team', free: 'Free' } as Record<string, string>)[lower];
      if (mapped) return mapped;
    } else if (provider === 'claude') {
      if (lower.includes('20x')) return 'Max 20x';
      if (lower.includes('5x')) return 'Max 5x';
      if (lower === 'claude_max' || lower === 'max') return 'Max';
      if (lower === 'claude_pro' || lower === 'pro') return 'Pro';
      if (lower === 'claude_team' || lower === 'team') return 'Team';
      if (lower === 'claude_enterprise' || lower === 'enterprise') return 'Enterprise';
    } else {
      if (lower.includes('ultra')) return 'Google AI Ultra';
      if (lower.includes('pro')) return 'Google AI Pro';
      if (lower.includes('business') || lower.includes('enterprise')) return 'Business';
      if (lower.includes('personal') || lower.includes('free')) return 'Personal';
    }
    return label;
  }
  return null;
}

function normalizeBucketGroup(raw: unknown): string | null {
  const g = cleanText(raw, 80);
  if (!g) return null;
  if (/claude.*gpt|gpt.*claude/i.test(g)) return 'Claude & GPT';
  if (/gemini/i.test(g)) return 'Gemini Models';
  return g;
}

function inferMinutes(minutes: number | null, name: string | null): number | null {
  if (minutes !== null && minutes > 0) return minutes;
  if (!name) return null;
  if (/five\s*hour|5\s*h/i.test(name)) return 300;
  if (/weekly|7\s*d/i.test(name)) return 10080;
  if (/monthly|30\s*d/i.test(name)) return 43200;
  return null;
}

function buildWindow(id: string, label: string, raw: unknown, fallbackMinutes: number | null, observedAt: number, group?: string | null): Window | null {
  if (!isRecord(raw)) return null;
  const used = finiteNumber(raw.usedPercent);
  const resetAt = timestampMs(raw.resetsAt);
  const minutes = inferMinutes(finiteNumber(raw.windowMinutes), label) ?? fallbackMinutes;
  if (used === null && resetAt === null) return null;
  return {
    id,
    ...(group ? { group } : {}),
    label,
    usedPercent: used === null ? null : Math.max(0, Math.min(100, used)),
    resetAt,
    observedAt,
    ...(minutes && minutes > 0 ? { minutes } : {}),
  };
}

function extractWindows(provider: 'codex' | 'claude' | 'antigravity', rl: JsonRecord | null, observedAt: number): Window[] {
  if (!rl) return [];
  const windows: Window[] = [];
  if (Array.isArray(rl.buckets) && rl.buckets.length) {
    for (const [index, bucket] of rl.buckets.slice(0, 30).entries()) {
      if (!isRecord(bucket)) continue;
      const group = normalizeBucketGroup(bucket.group);
      const name = cleanText(bucket.windowName, 80) ?? cleanText(bucket.name, 80) ?? `Window ${index + 1}`;
      const minutes = inferMinutes(finiteNumber(bucket.windowMinutes), `${name} ${cleanText(bucket.name, 80) ?? ''}`);
      const slug = group ? group.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') : 'bucket';
      const w = buildWindow(`${slug}-${minutes ?? index}`, name, bucket, minutes, observedAt, group);
      if (w) windows.push(w);
    }
    windows.sort((a, b) => (b.group ?? '').localeCompare(a.group ?? '') || (a.minutes ?? 1e9) - (b.minutes ?? 1e9));
    if (windows.length) return windows;
  }
  const session = buildWindow(
    provider === 'claude' ? 'five_hour' : 'primary_window',
    '5 hours',
    rl.session,
    300,
    observedAt,
  );
  if (session) windows.push(session);
  const weekly = buildWindow(
    provider === 'claude' ? 'seven_day' : 'secondary_window',
    'Weekly',
    rl.weekly,
    10080,
    observedAt,
  );
  if (weekly) windows.push(weekly);
  const monthly = buildWindow('monthly', 'Monthly', rl.monthly, 43200, observedAt);
  if (monthly) windows.push(monthly);
  return windows;
}

export function mapOrcaAccounts(result: JsonRecord, now = Date.now()): Account[] {
  const rateLimits = isRecord(result.rateLimits) ? result.rateLimits : {};
  const accounts: Account[] = [];

  for (const provider of PROVIDERS) {
    const section = isRecord(result[provider]) ? result[provider] : {};
    const managed = Array.isArray(section.accounts) ? section.accounts.filter(isRecord) : [];
    const activeId = cleanText(section.activeAccountId ?? section.selectedAccountId, 256);
    const activeRl = isRecord(rateLimits[provider]) ? rateLimits[provider] : null;
    const perAccountKey = provider === 'codex'
      ? 'inactiveCodexAccounts'
      : provider === 'claude'
        ? 'inactiveClaudeAccounts'
        : 'antigravityAccounts';
    const accountRlList = Array.isArray(rateLimits[perAccountKey]) ? rateLimits[perAccountKey].filter(isRecord) : [];
    const rlById = new Map<string, JsonRecord>();
    for (const item of accountRlList) {
      const accountId = cleanText(item.accountId, 256);
      if (accountId) rlById.set(accountId, item);
    }

    const entries: (JsonRecord & { __isSystem?: boolean })[] = [...managed];
    const hasSystemRl = provider !== 'antigravity' && Boolean(activeRl && (activeRl.session || activeRl.weekly || activeRl.monthly || activeRl.status === 'ok'));
    if (activeId === null && (isRecord(section.systemDefault) || hasSystemRl)) {
      const sys = isRecord(section.systemDefault) ? section.systemDefault : {};
      const sysMeta = isRecord(activeRl?.usageMetadata) ? activeRl.usageMetadata : {};
      entries.unshift({
        id: 'system',
        email: cleanText(sys.email, 256) ?? cleanText(sysMeta.accountEmail, 256) ?? 'System account',
        displayName: cleanText(sys.workspaceLabel ?? sys.displayName, 256) ?? 'System',
        workspaceLabel: sys.workspaceLabel,
        __isSystem: true,
      });
    }

    for (const entry of entries) {
      const id = cleanText(entry.id, 256);
      if (!id) continue;
      const isSystem = entry.__isSystem === true;
      const accountRecord = rlById.get(id);
      const isActive = isSystem || (activeId !== null && activeId === id) || accountRecord?.active === true;
      const rl = isRecord(accountRecord?.rateLimits)
        ? accountRecord.rateLimits
        : (isActive ? activeRl : null);
      const observedAt = timestampMs(rl?.updatedAt ?? accountRecord?.updatedAt ?? entry.updatedAt) ?? now;
      const windows = extractWindows(provider, rl, observedAt);
      const meta = isRecord(rl?.usageMetadata) ? rl.usageMetadata : {};
      const plan = normalizePlan(
        provider,
        entry.plan,
        entry.subscriptionType,
        meta.planType,
        meta.subscriptionType,
        entry.authMethod,
        entry.workspaceLabel,
      );
      const rlStatus = cleanText(rl?.status, 80)?.toLowerCase() ?? 'ok';
      const rlError = cleanText(rl?.error, 256);
      const quotaBlocked = windows.some(w => w.usedPercent !== null && w.usedPercent >= 100);
      const requiresSignIn = rlStatus === 'signed_out' || rlStatus === 'unauthenticated' || rlStatus === 'auth_required';
      const unavailable = !windows.length && (rlStatus === 'error' || rlStatus === 'unavailable' || Boolean(rlError));
      const available = !quotaBlocked && !requiresSignIn && !unavailable;
      const identity = { name: `${provider}:${id}`, authIndex: id };
      const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
      const email = cleanText(entry.email, 256) ?? cleanText(entry.displayName, 256) ?? id;
      const name = cleanText(entry.displayName, 256) ?? `${provider}:${id}`;

      accounts.push({
        key,
        identity,
        provider,
        email,
        name,
        status: isActive ? (quotaBlocked ? 'quota_blocked' : 'active') : (quotaBlocked ? 'quota_blocked' : 'ready'),
        disabled: false,
        available,
        requiresSignIn,
        quotaBlocked,
        unavailable,
        priority: isActive ? 0 : 10,
        windows,
        modelWindows: [],
        plan,
        credits: null,
        cooldowns: [],
        recent: [],
      });
    }
  }
  return accounts;
}

async function execAccountList(signal?: AbortSignal, cliOverride?: string): Promise<JsonRecord> {
  if (signal?.aborted) throw new OperationFailure('cancelled');
  let program: string;
  try {
    program = await discoverOrcaCli(cliOverride ?? process.env.CLIPROXY_USAGE_ORCA);
  } catch (error) {
    throw new OperationFailure(error instanceof OperationFailure ? error.reason : 'cli-missing');
  }
  if (signal?.aborted) throw new OperationFailure('cancelled');

  return new Promise((resolve, reject) => {
    const child = execFile(
      program,
      ['account', 'list', '--json'],
      { timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT, windowsHide: true, shell: false, signal },
      (error, stdout) => {
        if (error) {
          if (error.name === 'AbortError' || signal?.aborted) { reject(new OperationFailure('cancelled')); return; }
          if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') { reject(new OperationFailure('output-limit')); return; }
          if (error.killed || error.code === 'ETIMEDOUT') { reject(new OperationFailure('timeout')); return; }
          if (error.signal) { reject(new OperationFailure('exit', null, error.signal)); return; }
          if (typeof error.code === 'number') { reject(new OperationFailure('exit', error.code)); return; }
          reject(new OperationFailure('spawn'));
          return;
        }
        try {
          const parsed: unknown = JSON.parse(String(stdout).replace(/^\uFEFF/, ''));
          if (!isRecord(parsed) || parsed.ok !== true || !isRecord(parsed.result)) throw new Error();
          resolve(parsed.result);
        } catch {
          reject(new OperationFailure('response'));
        }
      },
    );
    void child;
  });
}

export async function runCollector(request: CollectorRequest, signal?: AbortSignal, cliOverride?: string): Promise<CollectorResult> {
  if (request.profile.transport !== 'local') throw new OperationFailure('profile');
  const observedAt = Date.now();
  const result = await execAccountList(signal, cliOverride);
  const accounts = mapOrcaAccounts(result, observedAt);

  if (request.operation === 'read') return { accounts, observedAt };
  if (request.operation === 'quota-batch') {
    const requested = request.identities ?? [];
    const quotaObservations = requested.flatMap(identity => {
      const account = accounts.find(a => a.identity.name === identity.name && a.identity.authIndex === identity.authIndex);
      if (!account) return [];
      return [{ identity: account.identity, rich: { windows: account.windows, plan: account.plan, observedAt } }];
    });
    return { accounts, observedAt, quotaObservations };
  }
  if (request.operation === 'rich') {
    const account = request.identity
      ? accounts.find(a => a.identity.name === request.identity!.name && a.identity.authIndex === request.identity!.authIndex)
      : undefined;
    return {
      accounts,
      observedAt,
      ...(account ? { rich: { windows: account.windows, plan: account.plan, observedAt } } : { error: 'Account was not found in Orca.', code: 'stale' }),
    };
  }
  return { accounts, observedAt, mutation: 'not_applied' };
}
