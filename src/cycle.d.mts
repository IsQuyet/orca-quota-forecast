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
}
export interface CycleSegment {
  key: string;
  label: string;
  plan: string;
  weight: number;
  remainingPercent: number;
  contribution: number;
  lastUsedAt: number | null;
}
export interface CyclePoint { at: number; value: number; segments: CycleSegment[] }
export interface CyclePool {
  period: number;
  totalWeight: number;
  excluded: number;
  points: CyclePoint[];
  events: CycleEvent[];
  recentKey: string | null;
}
export function subscriptionWeight(provider: string, plan: string | null | undefined): number | null;
export function subscriptionLabel(account: Account): string;
export function cyclePools(accounts: Account[], provider: string, now?: number): CyclePool[];
export function periodLabel(minutes: number): string;
