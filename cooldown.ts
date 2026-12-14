// Shared provider cooldowns.
//
// One 429 or one rejected credential should not park a provider for the whole
// process: it should park it for a window and let the caller fall through to the
// next provider, then come back when the window expires. This mirrors OpenCode's
// websearch failover — 60 seconds on a rate limit, 15 minutes on a used-up quota
// or a provider-reported error.
//
// Cooldowns are process-wide, which is the right scope here: the allowances they
// guard are per IP per day, and every tool call in the session shares that IP.

export const RATE_LIMIT_FALLBACK_MS = 60_000;
export const RATE_LIMIT_MAX_MS = 5 * 60_000;
export const QUOTA_COOLDOWN_MS = 15 * 60_000;

const until = new Map<string, number>();

/** Milliseconds left on a provider's cooldown; 0 when it may be used. */
export function cooldownRemaining(key: string): number {
  const expiry = until.get(key);
  if (expiry === undefined) return 0;
  const left = expiry - Date.now();
  if (left <= 0) {
    until.delete(key);
    return 0;
  }
  return left;
}

/** Parks a provider until at least `ms` from now. Never shortens an existing window. */
export function coolDown(key: string, ms: number): void {
  if (!Number.isFinite(ms) || ms <= 0) return;
  const expiry = Date.now() + ms;
  if (expiry > (until.get(key) ?? 0)) until.set(key, expiry);
}

export function clearCooldown(key?: string): void {
  if (key === undefined) until.clear();
  else until.delete(key);
}

/**
 * Retry-After arrives either as seconds or as an HTTP date. Absent, absurd, or
 * unparseable values fall back to `fallbackMs`, so a server asking for an hour
 * still only parks the provider for `maxMs`.
 */
export function retryAfterMs(headers: Headers, fallbackMs: number, maxMs = RATE_LIMIT_MAX_MS): number {
  const raw = headers.get("retry-after")?.trim();
  if (!raw) return fallbackMs;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.min(Math.max(seconds * 1000, 1000), maxMs);
  const date = Date.parse(raw);
  if (Number.isFinite(date)) return Math.min(Math.max(date - Date.now(), 1000), maxMs);
  return fallbackMs;
}

/** Remaining cooldown per key, for status output. */
export function cooldownStatus(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const key of [...until.keys()]) {
    const left = cooldownRemaining(key);
    if (left > 0) out[key] = Math.round(left / 1000);
  }
  return out;
}