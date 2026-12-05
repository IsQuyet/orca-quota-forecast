export type JsonObject = Record<string, unknown>;

export function object(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
export function text(value: unknown, max = 1024): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/[\x00-\x1f\x7f]/g, '').trim();
  return clean ? clean.slice(0, max) : null;
}
export function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
export function bool(value: unknown): boolean | null { return typeof value === 'boolean' ? value : null; }
export function timestamp(value: unknown): number | null {
  const number = finite(value);
  if (number !== null) return number > 0 ? (number < 1e12 ? number * 1000 : number) : null;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}
export function retryAt(value: unknown, now = Date.now()): number | null {
  const raw = Array.isArray(value) ? value[0] : value;
  const seconds = typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : null;
  if (seconds !== null && Number.isFinite(seconds)) return now + Math.min(86400, Math.max(0, seconds)) * 1000;
  const absolute = typeof raw === 'string' ? Date.parse(raw) : Number.NaN;
  return Number.isFinite(absolute) && absolute > now ? Math.min(absolute, now + 86400000) : null;
}
