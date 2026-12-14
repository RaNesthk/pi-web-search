// Keenable web search and page reading.
//
// Keyless access needs no account or key: send X-Keenable-Title (required; the
// server rejects requests without it) and use the public endpoints. With a key,
// the authenticated endpoints are used instead and max_age_hours works.
//
// A 429 parks the provider for the window the server asks for; a rejected key or
// an exhausted monthly quota parks it for 15 minutes. Nothing is disabled for the
// rest of the process, so a provider recovers on its own.

import {
  clearCooldown,
  coolDown,
  cooldownRemaining,
  QUOTA_COOLDOWN_MS,
  RATE_LIMIT_FALLBACK_MS,
  retryAfterMs,
} from "./cooldown.ts";

const KEY = "keenable";
const API_BASE = () => process.env.KEENABLE_API_BASE?.trim().replace(/\/+$/, "") || "https://api.keenable.ai";
const MAX_RESULTS = 20;
const MAX_SNIPPET_CHARS = 10_000;

const snippetChars = (): number => {
  const raw = Number(process.env.KEENABLE_SNIPPET_MAX ?? "");
  if (!Number.isFinite(raw)) return 600;
  return Math.max(180, Math.min(MAX_SNIPPET_CHARS, Math.trunc(raw)));
};

const apiKey = () => process.env.KEENABLE_API_KEY?.trim() || undefined;
const keyed = () => apiKey() !== undefined;

/** The public endpoints require an identifying app title; the authenticated ones ignore it. */
const appTitle = () => process.env.KEENABLE_APP_TITLE?.trim() || "Pi Coding Agent";

const headers = (): Record<string, string> => {
  const key = apiKey();
  if (key) return { "X-API-Key": key };
  return { "X-Keenable-Title": appTitle() };
};

/** True when the provider is not parked by a rate limit or rejected credential. */
export function keenableAvailable(): boolean {
  return cooldownRemaining(KEY) === 0;
}

export function keenableCooldownSeconds(): number {
  return Math.ceil(cooldownRemaining(KEY) / 1000);
}

/** One retry on 429 after the server's window; anything else parks the provider. */
async function request(url: string, body: Record<string, unknown>, signal?: AbortSignal, timeoutMs?: number): Promise<Response> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error("Keenable request timed out")), timeoutMs ?? 30_000);
  const onAbort = () => ac.abort(signal?.reason ?? new Error("Keenable request cancelled"));
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();

  const init: RequestInit = {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers() },
    body: JSON.stringify(body),
    signal: ac.signal,
  };

  try {
    let res = await fetch(url, init);
    if (res.status === 429) {
      coolDown(KEY, retryAfterMs(res.headers, RATE_LIMIT_FALLBACK_MS));
      const wait = Number(res.headers.get("retry-after") ?? "");
      if (Number.isFinite(wait) && wait > 0 && wait <= 10) {
        await new Promise((resolve) => setTimeout(resolve, wait * 1000));
        res = await fetch(url, init);
        if (res.ok) return res;
      }
      throw new Error(`Keenable rate limited (HTTP ${res.status})`);
    }
    if (res.status === 401 || res.status === 402 || res.status === 403) {
      coolDown(KEY, QUOTA_COOLDOWN_MS);
      const body = await res.text().catch(() => "");
      throw new Error(`Keenable rejected the request (HTTP ${res.status}): ${body.slice(0, 200)}`);
    }
    return res;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export interface KeenableSearchHit {
  url: string;
  title: string;
  description: string;
  published?: string;
}

export async function keenableSearch(query: string, numResults = 5, signal?: AbortSignal): Promise<KeenableSearchHit[]> {
  // Supported search parameters: query, mode, query_time, snippet_max_length,
  // max_results, disable_cards, moderation, safety_mode, objective, acquired_*,
  // published_*, site, exclude_domains. The API rejects unknown parameters with
  // a 400 that names the fix, so the body stays minimal.
  const body = {
    query,
    max_results: Math.max(1, Math.min(numResults, MAX_RESULTS)),
    snippet_max_length: snippetChars(),
  };

  const endpoint = keyed() ? `${API_BASE()}/v1/search` : `${API_BASE()}/v1/search/public`;
  const res = await request(endpoint, body, signal);
  if (!res.ok) throw new Error(`Keenable search failed (HTTP ${res.status}): ${(await res.text()).slice(0, 200)}`);

  const json = (await res.json()) as Record<string, unknown>;
  const results = Array.isArray(json.results) ? json.results : [];

  return results
    .map((item) => {
      const hit = item as Record<string, unknown>;
      // `description` is frequently empty; the snippet carries the text.
      const description =
        (typeof hit.description === "string" && hit.description) || (typeof hit.snippet === "string" ? hit.snippet : "");
      return {
        url: typeof hit.url === "string" ? hit.url : "",
        title: typeof hit.title === "string" ? hit.title : "",
        description,
        published: typeof hit.published_at === "string" ? hit.published_at : undefined,
      };
    })
    .filter((hit) => hit.url.length > 0);
}

export interface KeenableFetchResult {
  content: string;
  title?: string;
  truncated?: boolean;
}

export async function keenableFetch(
  url: string,
  opts: { maxChars?: number; live?: boolean; signal?: AbortSignal } = {},
): Promise<KeenableFetchResult> {
  // Fetch takes a nested body: { urls, content: { max_chars }, retrieval: { max_age_hours } }.
  // max_age_hours 0 reads the page live instead of from cache.
  const body: Record<string, unknown> = {
    urls: [url],
    content: { max_chars: Math.max(1_000, Math.min(opts.maxChars ?? 200_000, 1_000_000)) },
  };
  if (opts.live ?? false) body.retrieval = { max_age_hours: 0 };

  const endpoint = keyed() ? `${API_BASE()}/v1/fetch` : `${API_BASE()}/v1/fetch/public`;
  const res = await request(endpoint, body, opts.signal);
  if (!res.ok) throw new Error(`Keenable fetch failed (HTTP ${res.status}): ${(await res.text()).slice(0, 200)}`);

  const json = (await res.json()) as Record<string, unknown>;
  const results = Array.isArray(json.results) ? json.results : [];
  const item = (results[0] ?? {}) as Record<string, unknown>;
  const content = typeof item.content === "string" ? item.content : "";
  const title = typeof item.title === "string" ? item.title : undefined;
  const truncated = typeof item.truncated === "boolean" ? item.truncated : undefined;

  return { content, title, truncated };
}

export function keenableStatus() {
  return {
    provider: "keenable",
    apiBase: API_BASE(),
    keyed: keyed(),
    appTitle: appTitle(),
    cooldownSeconds: keenableCooldownSeconds(),
  };
}

export function resetKeenableCooldown(): void {
  clearCooldown(KEY);
}