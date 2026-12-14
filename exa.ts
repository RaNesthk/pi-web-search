// Exa web search over its hosted MCP endpoint.
//
// Keyless access works with no key and no account: the server exposes
// web_search_exa, which answers with formatted text blocks rather than JSON.
// Adding EXA_API_KEY switches the session to web_search_advanced_exa, which
// returns Exa's search JSON and accepts domain, date and highlight filters.
//
// Exa's MCP is stateful: initialize returns Mcp-Session-Id, which mcp.ts echoes
// on every later request, and the ?tools= query selects the tool set a session
// offers. Keyless search is throttled per IP, so a limit parks the provider for
// the window the server asks for instead of disabling it.

import { McpError, mcpCall } from "./mcp.ts";
import {
  clearCooldown,
  coolDown,
  cooldownRemaining,
  QUOTA_COOLDOWN_MS,
  RATE_LIMIT_FALLBACK_MS,
} from "./cooldown.ts";

const KEY = "exa";
const BASIC_TOOL = "web_search_exa";
const ADVANCED_TOOL = "web_search_advanced_exa";
const MAX_RESULTS = 10;
const MAX_CONTENT_CHARS = 4_000;

// A limit announced in the tool's own text, not as an HTTP status.
const ALLOWANCE_RE = /rate limit|too many requests|quota|limit reached|out of credits|allowance/i;

const MCP_URL = () => process.env.EXA_MCP_URL?.trim() || "https://mcp.exa.ai/mcp";
const apiKey = () => process.env.EXA_API_KEY?.trim() || undefined;
const keyed = () => apiKey() !== undefined;

const authHeaders = (): Record<string, string> => {
  const key = apiKey();
  return key ? { "x-api-key": key } : {};
};

// The basic tool requires an `objective`; an extension sees no conversation, so
// a stable sentence is sent unless EXA_OBJECTIVE overrides it.
const objective = () =>
  process.env.EXA_OBJECTIVE?.trim() ||
  "Find current, citable web sources that answer the user's question.";

/** False while the provider is parked after a rate limit or rejected credential. */
export function exaAvailable(): boolean {
  return cooldownRemaining(KEY) === 0;
}

export function exaCooldownSeconds(): number {
  return Math.ceil(cooldownRemaining(KEY) / 1000);
}

export interface ExaHit {
  url: string;
  title: string;
  description: string;
  published?: string;
}

// Exa writes "N/A" for an unknown date, and a placeholder that reaches the
// formatter would render as "Invalid Date".
function cleanPublished(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.toUpperCase() === "N/A" || trimmed === "-") return undefined;
  return Number.isFinite(Date.parse(trimmed)) ? trimmed : undefined;
}

/**
 * Split the formatted reply into result blocks. Metadata is read from the block
 * header only, so a quoted "Author:" line inside page text is not taken as the
 * source's own.
 */
function parseBlocks(text: string): ExaHit[] {
  const blocks = text.split(/(?=^Title: )/m).filter((block) => block.trim().length > 0);
  const hits: ExaHit[] = [];

  for (const block of blocks) {
    const url = block.match(/^URL: (.+)/m)?.[1]?.trim() ?? "";
    if (!url) continue;

    let content = "";
    let contentStart = block.length;
    const textStart = block.indexOf("\nText: ");
    if (textStart >= 0) {
      content = block.slice(textStart + "\nText: ".length).trim();
      contentStart = textStart;
    } else {
      const highlights = block.match(/\nHighlights:\s*\n/);
      if (highlights?.index !== undefined) {
        content = block.slice(highlights.index + highlights[0].length).trim();
        contentStart = highlights.index;
      }
    }
    content = content.replace(/\n---\s*$/, "").trim().slice(0, MAX_CONTENT_CHARS);
    const header = block.slice(0, contentStart);

    hits.push({
      url,
      title: block.match(/^Title: (.+)/m)?.[1]?.trim() ?? url,
      description: content,
      published: cleanPublished(header.match(/^Published: (.+)/m)?.[1]),
    });
  }
  return hits;
}

/** The advanced tool answers with Exa's search JSON. */
function parseJson(text: string): ExaHit[] | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const results = (json as { results?: unknown }).results;
  if (!Array.isArray(results)) return null;

  return results
    .map((item) => {
      const hit = item as Record<string, unknown>;
      const url = typeof hit.url === "string" ? hit.url : "";
      const body = typeof hit.text === "string" ? hit.text : typeof hit.snippet === "string" ? hit.snippet : "";
      return {
        url,
        title: typeof hit.title === "string" && hit.title ? hit.title : url,
        description: body.slice(0, MAX_CONTENT_CHARS),
        published: cleanPublished(typeof hit.publishedDate === "string" ? hit.publishedDate : undefined),
      };
    })
    .filter((hit) => hit.url.length > 0);
}

async function search(query: string, numResults: number, signal?: AbortSignal, timeoutMs?: number): Promise<ExaHit[]> {
  const want = Math.max(1, Math.min(numResults, MAX_RESULTS));

  try {
    // Keyed sessions get the advanced tool and its JSON; keyless ones get the
    // basic tool, whose reply is prose blocks.
    const tool = keyed() ? ADVANCED_TOOL : BASIC_TOOL;
    const args: Record<string, unknown> = keyed()
      ? { query, numResults: want, textMaxCharacters: MAX_CONTENT_CHARS, enableHighlights: false }
      : { query, numResults: want, objective: objective() };

    const url = `${MCP_URL()}?tools=${tool}`;
    const result = await mcpCall(url, tool, args, { signal, timeoutMs, headers: authHeaders() });

    if (result.isError) {
      const detail = result.text.slice(0, 300);
      if (ALLOWANCE_RE.test(detail)) coolDown(KEY, RATE_LIMIT_FALLBACK_MS);
      throw new McpError(`Exa search failed: ${detail}`);
    }
    if (!result.text.trim()) throw new McpError("Exa search returned empty content");

    const hits = parseJson(result.text) ?? parseBlocks(result.text);
    if (hits.length === 0) throw new McpError(`Exa returned no parseable results: ${result.text.slice(0, 200)}`);
    return hits.slice(0, want);
  } catch (err) {
    if (err instanceof McpError && typeof err.status === "number") {
      if (err.status === 429) coolDown(KEY, err.retryAfterMs ?? RATE_LIMIT_FALLBACK_MS);
      else if (err.status === 401 || err.status === 402 || err.status === 403) coolDown(KEY, QUOTA_COOLDOWN_MS);
    }
    throw err;
  }
}

export async function exaSearch(query: string, numResults = 5, signal?: AbortSignal, timeoutMs?: number): Promise<ExaHit[]> {
  return search(query, numResults, signal, timeoutMs);
}

export function exaStatus() {
  return {
    provider: "exa",
    transport: "mcp",
    url: `${MCP_URL()}?tools=${keyed() ? ADVANCED_TOOL : BASIC_TOOL}`,
    keyed: keyed(),
    cooldownSeconds: exaCooldownSeconds(),
  };
}

export function resetExaCooldown(): void {
  clearCooldown(KEY);
}