// Firecrawl web search and scraping over its hosted MCP endpoint.
//
// This is the same hosted service the REST API exposes, and it is the endpoint
// OpenCode calls. Keyless works with no auth header at all, and the server owns
// the allowance, so nothing is counted locally: instead of a budget counter the
// provider is parked for the window the server describes and the caller falls
// through to the next provider.
//
// Two shapes of "no" arrive, and both are handled:
//   - HTTP 429 (per-minute limit), parked for Retry-After or 60s;
//   - a tool-level error saying the daily keyless limit was reached, which the
//     server reports in prose rather than as a status. That parks the provider
//     until the next UTC midnight, when the daily allowance resets.

import { McpError, mcpCall, parseJsonText } from "./mcp.ts";
import {
  clearCooldown,
  coolDown,
  cooldownRemaining,
  QUOTA_COOLDOWN_MS,
  RATE_LIMIT_FALLBACK_MS,
} from "./cooldown.ts";

const KEY = "firecrawl";
const MAX_TEXT_CHARS = 400_000;
const MAX_LIMIT = 20;

// The daily keyless allowance is announced in the tool's error text, not in a
// status code, so the wording is the only signal available.
const ALLOWANCE_RE = /daily limit|credits ran out|out of credits|allowance|quota/i;

// Milliseconds until the next UTC midnight, when Firecrawl resets its daily cap.
function msUntilUtcMidnight(): number {
  const now = new Date();
  const nextMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return nextMidnight - Date.now();
}

const MCP_URL = () => process.env.FIRECRAWL_MCP_URL?.trim() || "https://mcp.firecrawl.dev/v2/mcp";

const apiKey = () => process.env.FIRECRAWL_API_KEY?.trim() || undefined;
const keyed = () => apiKey() !== undefined;

const authHeaders = (): Record<string, string> => {
  const key = apiKey();
  return key ? { Authorization: `Bearer ${key}` } : {};
};

// The hosted tools require an `objective`: the caller's goal in one sentence.
// An extension sees no conversation, so a stable sentence is sent unless
// FIRECRAWL_OBJECTIVE overrides it.
const objective = () =>
  process.env.FIRECRAWL_OBJECTIVE?.trim() ||
  "Find current, citable web sources that answer the user's question.";

/** False while the provider is parked after a rate limit or rejected credential. */
export function firecrawlAvailable(): boolean {
  return cooldownRemaining(KEY) === 0;
}

export function firecrawlCooldownSeconds(): number {
  return Math.ceil(cooldownRemaining(KEY) / 1000);
}

async function call(tool: string, args: Record<string, unknown>, signal?: AbortSignal, timeoutMs?: number): Promise<Record<string, unknown>> {
  try {
    const result = await mcpCall(MCP_URL(), tool, args, { signal, timeoutMs, headers: authHeaders() });
    if (result.isError) {
      const detail = result.text.slice(0, 300);
      if (ALLOWANCE_RE.test(detail)) coolDown(KEY, msUntilUtcMidnight());
      throw new McpError(`Firecrawl ${tool} failed: ${detail}`);
    }
    const json = parseJsonText(result.text);
    if (json.success === false) {
      const detail = String(json.error ?? "").slice(0, 300);
      if (ALLOWANCE_RE.test(detail)) coolDown(KEY, msUntilUtcMidnight());
      throw new McpError(`Firecrawl ${tool} reported failure: ${detail}`);
    }
    return json;
  } catch (err) {
    if (err instanceof McpError && typeof err.status === "number") {
      if (err.status === 429) coolDown(KEY, err.retryAfterMs ?? RATE_LIMIT_FALLBACK_MS);
      else if (err.status === 401 || err.status === 402 || err.status === 403) coolDown(KEY, QUOTA_COOLDOWN_MS);
    }
    throw err;
  }
}

export interface FirecrawlSearchHit {
  url: string;
  title: string;
  description: string;
  published?: string;
}

export async function firecrawlSearch(
  query: string,
  numResults = 5,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<FirecrawlSearchHit[]> {
  const json = await call(
    "firecrawl_search",
    {
      query,
      limit: Math.max(1, Math.min(numResults, MAX_LIMIT)),
      objective: objective(),
      highlights: false,
      enrichment: false,
    },
    signal,
    timeoutMs,
  );

  // Search answers with { success, data: { web: [...] } }; accept a top-level
  // web array too so a future shape change does not silently return nothing.
  const data = (json.data ?? json) as Record<string, unknown>;
  const web = Array.isArray(data.web) ? data.web : [];

  return web
    .map((item) => {
      const hit = item as Record<string, unknown>;
      return {
        url: typeof hit.url === "string" ? hit.url : "",
        title: typeof hit.title === "string" ? hit.title : "",
        description: typeof hit.description === "string" ? hit.description : "",
        published: typeof hit.publishedDate === "string" ? hit.publishedDate : undefined,
      };
    })
    .filter((hit) => hit.url.length > 0);
}

export interface FirecrawlScrapeResult {
  markdown: string;
  title?: string;
  metadata?: Record<string, unknown>;
}

export async function firecrawlScrape(
  url: string,
  opts: { formats?: string[]; maxAge?: number; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<FirecrawlScrapeResult> {
  const json = await call(
    "firecrawl_scrape",
    {
      url,
      formats: opts.formats ?? ["markdown"],
      objective: objective(),
      onlyMainContent: true,
      removeBase64Images: true,
      ...(opts.maxAge === undefined ? {} : { maxAge: opts.maxAge }),
    },
    opts.signal,
    opts.timeoutMs,
  );

  // Scrape answers with the document at the top level ({ markdown, metadata }),
  // while the REST shape nests it under data. Handle both.
  const data = (json.data ?? json) as Record<string, unknown>;
  const markdown = typeof data.markdown === "string" ? data.markdown.slice(0, MAX_TEXT_CHARS) : "";
  const metadata = (data.metadata as Record<string, unknown> | undefined) ?? undefined;
  const title = typeof metadata?.title === "string" ? metadata.title : undefined;

  return { markdown, title, metadata };
}

export function firecrawlStatus() {
  return {
    provider: "firecrawl",
    transport: "mcp",
    url: MCP_URL(),
    keyed: keyed(),
    cooldownSeconds: firecrawlCooldownSeconds(),
  };
}

export function resetFirecrawlCooldown(): void {
  clearCooldown(KEY);
}