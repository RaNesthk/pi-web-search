// TinyFish search over its hosted MCP server.
//
// Keyless access is real but needs a header: without
// `X-TinyFish-Access-Mode: keyless` the server answers 401 "Valid OAuth Bearer
// token required". Keyless exposes the `search` tool only — fetch and browser
// automation need an account, so TinyFish is a search provider here, never a
// fetch fallback.
//
// Keyed requests are rejected unless the `Mcp-Session-Id` returned by initialize
// is echoed back on later calls; mcp.ts does that for every request, keyed or not.
//
// The free tier is 30 searches/min, 500/hour and 12,000/day with no card, so a
// limit parks the provider for a window rather than disabling it.

import { McpError, mcpCall, parseJsonText } from "./mcp.ts";
import {
  clearCooldown,
  coolDown,
  cooldownRemaining,
  QUOTA_COOLDOWN_MS,
  RATE_LIMIT_FALLBACK_MS,
} from "./cooldown.ts";

const KEY = "tinyfish";
const MCP_URL = () => process.env.TINYFISH_MCP_URL?.trim() || "https://agent.tinyfish.ai/mcp";
const PAGE_SIZE = 10;
const MAX_PAGES = 10;

// The tool ranks results against the caller's intent, so a purpose helps. An
// extension sees no conversation; TINYFISH_PURPOSE overrides the default.
const purpose = () =>
  process.env.TINYFISH_PURPOSE?.trim() ||
  "Find current, citable web sources that answer the user's question.";

// A limit announced in the tool's own text, not as an HTTP status.
const ALLOWANCE_RE = /rate limit|too many requests|quota|limit reached|out of credits|allowance/i;

const apiKey = () => process.env.TINYFISH_API_KEY?.trim() || undefined;
const keyed = () => apiKey() !== undefined;

const authHeaders = (): Record<string, string> => {
  const key = apiKey();
  return key ? { "X-API-Key": key } : { "X-TinyFish-Access-Mode": "keyless" };
};

/** False while the provider is parked after a rate limit or rejected credential. */
export function tinyfishAvailable(): boolean {
  return cooldownRemaining(KEY) === 0;
}

export function tinyfishCooldownSeconds(): number {
  return Math.ceil(cooldownRemaining(KEY) / 1000);
}

async function call(args: Record<string, unknown>, signal?: AbortSignal, timeoutMs?: number): Promise<Record<string, unknown>> {
  try {
    const result = await mcpCall(MCP_URL(), "search", args, { signal, timeoutMs, headers: authHeaders() });
    if (result.isError) {
      const detail = result.text.slice(0, 300);
      if (ALLOWANCE_RE.test(detail)) coolDown(KEY, RATE_LIMIT_FALLBACK_MS);
      throw new McpError(`TinyFish search failed: ${detail}`);
    }
    return parseJsonText(result.text);
  } catch (err) {
    if (err instanceof McpError && typeof err.status === "number") {
      if (err.status === 429) coolDown(KEY, err.retryAfterMs ?? RATE_LIMIT_FALLBACK_MS);
      else if (err.status === 401 || err.status === 402 || err.status === 403) coolDown(KEY, QUOTA_COOLDOWN_MS);
    }
    throw err;
  }
}

export interface TinyFishSearchHit {
  url: string;
  title: string;
  description: string;
  published?: string;
}

function readItems(json: Record<string, unknown>): Array<Record<string, unknown>> {
  const results = json.results;
  return Array.isArray(results) ? (results as Array<Record<string, unknown>>) : [];
}

export async function tinyfishSearch(
  query: string,
  numResults = 5,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<TinyFishSearchHit[]> {
  const want = Math.max(1, Math.min(numResults, PAGE_SIZE * MAX_PAGES));
  const hits: TinyFishSearchHit[] = [];

  // The tool takes no count: it returns a page of 10 and paginates with `page`.
  let page = 0;
  let items = readItems(await call({ query, purpose: purpose() }, signal, timeoutMs));

  while (items.length > 0 && hits.length < want && page < MAX_PAGES) {
    for (const item of items) {
      const url = typeof item.url === "string" ? item.url : "";
      if (!url) continue;
      hits.push({
        url,
        title: typeof item.title === "string" ? item.title : "",
        description: typeof item.snippet === "string" ? item.snippet : "",
        published: typeof item.date === "string" ? item.date : undefined,
      });
      if (hits.length >= want) break;
    }
    // A short page is the last one.
    if (items.length < PAGE_SIZE || hits.length >= want) break;
    page++;
    items = readItems(await call({ query, purpose: purpose(), page }, signal, timeoutMs));
  }

  return hits.slice(0, want);
}

export function tinyfishStatus() {
  return {
    provider: "tinyfish",
    transport: "mcp",
    url: MCP_URL(),
    keyed: keyed(),
    cooldownSeconds: tinyfishCooldownSeconds(),
  };
}

export function resetTinyfishCooldown(): void {
  clearCooldown(KEY);
}