// Minimal streamable-HTTP MCP client, used for the hosted Firecrawl server.
//
// Enough for the servers this extension talks to: initialize once per URL, then
// tools/call. Neither hosted server requires the notifications/initialized
// handshake, but a server that answers with an Mcp-Session-Id gets it echoed on
// later requests, which is what stateful servers (TinyFish and similar) demand.
//
// Responses arrive either as application/json or as a single SSE frame, so both
// are parsed. Errors carry the HTTP status and any Retry-After so callers can
// park the provider instead of disabling it.

export interface McpResult {
  text: string;
  isError: boolean;
}

export interface McpCallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  headers?: Record<string, string>;
}

const PROTOCOL_VERSION = "2025-06-18";
const CLIENT_INFO = { name: "pi-web-search", version: "1.0.0" };
const ACCEPT = "application/json, text/event-stream";
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 300_000;

export class McpError extends Error {
  readonly status?: number;
  readonly retryAfterMs?: number;
  constructor(message: string, status?: number, retryAfterMs?: number) {
    super(message);
    this.name = "McpError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

interface Session {
  sessionId?: string;
}

// One initialize per URL for the life of the process. A server that rejects the
// stale session clears it and re-initializes on the next call.
const sessions = new Map<string, Session>();

let nextId = 1;

/**
 * Streamable HTTP answers with plain JSON or with SSE frames. Take the last
 * frame that carries a JSON-RPC result or error; ignore progress notifications.
 */
function parsePayload(body: string): { result?: unknown; error?: { code?: number; message?: string } } {
  const trimmed = body.trimStart();
  if (trimmed.startsWith("{")) return JSON.parse(trimmed) as { result?: unknown; error?: { code?: number; message?: string } };

  const frames = [...body.matchAll(/^data:\s*(.+)$/gm)].map((m) => m[1]);
  for (let i = frames.length - 1; i >= 0; i--) {
    try {
      const payload = JSON.parse(frames[i]) as { result?: unknown; error?: { code?: number; message?: string } };
      if (payload && (payload.result !== undefined || payload.error !== undefined)) return payload;
    } catch {
      /* not a JSON frame; keep looking backwards */
    }
  }
  throw new McpError(`MCP response was not JSON-RPC: ${body.slice(0, 200)}`);
}

async function rpc(
  url: string,
  method: string,
  params: Record<string, unknown>,
  session: Session | undefined,
  options: McpCallOptions,
): Promise<unknown> {
  const timeoutMs = Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error("MCP request timed out")), timeoutMs);
  const onAbort = () => ac.abort(options.signal?.reason ?? new Error("MCP request cancelled"));
  options.signal?.addEventListener("abort", onAbort, { once: true });
  if (options.signal?.aborted) onAbort();

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: ACCEPT,
    ...options.headers,
  };
  if (session?.sessionId) headers["Mcp-Session-Id"] = session.sessionId;

  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
      signal: ac.signal,
    });

    const sessionId = res.headers.get("mcp-session-id");
    if (sessionId && session) session.sessionId = sessionId;

    if (!res.ok) {
      let detail = "";
      try {
        const body = (await res.json()) as { error?: { message?: string }; message?: string };
        detail = body.error?.message ?? body.message ?? "";
      } catch {
        /* body is not JSON */
      }
      throw new McpError(
        `MCP HTTP ${res.status}${detail ? ` — ${detail}` : ""}`,
        res.status,
        res.status === 429 ? Number(res.headers.get("retry-after") ?? "") * 1000 || undefined : undefined,
      );
    }

    const payload = parsePayload(await res.text());
    if (payload.error) throw new McpError(`MCP error — ${payload.error.message ?? `code ${payload.error.code}`}`);
    return payload.result;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

/** Initialize once, then call one tool. Returns the joined text of its content blocks. */
export async function mcpCall(url: string, tool: string, args: Record<string, unknown>, options: McpCallOptions = {}): Promise<McpResult> {
  let session = sessions.get(url);
  if (!session) {
    session = {};
    sessions.set(url, session);
    await rpc(
      url,
      "initialize",
      { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
      session,
      options,
    );
  }

  try {
    const result = (await rpc(url, "tools/call", { name: tool, arguments: args }, session, options)) as {
      content?: Array<{ type?: string; text?: string }>;
      isError?: boolean;
      structuredContent?: unknown;
    };
    const text = (result.content ?? [])
      .filter((block) => typeof block.text === "string")
      .map((block) => block.text as string)
      .join("");
    return { text, isError: Boolean(result.isError) };
  } catch (err) {
    // A stale session is the usual reason for a 4xx here: drop it and retry once.
    const status = err instanceof McpError ? err.status : undefined;
    if (status === 400 || status === 404) {
      sessions.delete(url);
      sessions.set(url, {});
      const fresh = sessions.get(url) as Session;
      await rpc(
        url,
        "initialize",
        { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
        fresh,
        options,
      );
      const result = (await rpc(url, "tools/call", { name: tool, arguments: args }, fresh, options)) as {
        content?: Array<{ type?: string; text?: string }>;
        isError?: boolean;
      };
      const text = (result.content ?? [])
        .filter((block) => typeof block.text === "string")
        .map((block) => block.text as string)
        .join("");
      return { text, isError: Boolean(result.isError) };
    }
    throw err;
  }
}

/** Parse a tool result that is JSON text, tolerating both response shapes. */
export function parseJsonText(text: string): Record<string, unknown> {
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new McpError(`MCP tool returned non-JSON text: ${text.slice(0, 200)}`);
  }
}