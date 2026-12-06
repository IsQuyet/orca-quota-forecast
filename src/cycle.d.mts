import type { Account } from './types.ts';

export interface CycleEvent {
  at: number;
  kind: 'reset' | 'cooldown';
  key: string;
  plan: string;
  account: string;
  weight: number;
  change: number;
  period: number;
  group: string | null;
}
export interface CycleSegment {
  key: string;
  label: string;
  plan: string;
  weight: number;
  remainingPercent: number;
  rawRemainingPercent?: number;
  resetAt?: number | null;
  active?: boolean;
  contribution: number;
}
export interface CyclePoint { at: number; value: number; segments: CycleSegment[] }
export interface CyclePool {
  group: string | null;
  period: number;
  totalWeight: number;
  excluded: number;
  staleIncluded: number;
  oldestObservedAt: number | null;
  staleKeys: string[];
  memberKeys: string[];
  points: CyclePoint[];
  events: CycleEvent[];
}
export function subscriptionWeight(provider: string, plan: string | null | undefined): number | null;
export function subscriptionLabel(account: Account): string;
export function cyclePools(accounts: Account[], provider: string, now?: number, options?: { strictFreshness?: boolean }): CyclePool[];
export function periodLabel(minutes: number): string;
