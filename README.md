# web-search extension

> This plugin is created by Qwen 4 35B A3B.

Two tools: `web_search` and `web_fetch`.

## Search providers

`web_search` walks this chain and returns the first provider that yields results:

| Order | Provider | Requires | Notes |
|---|---|---|---|
| 1 | Brave | `BRAVE_API_KEY` | |
| 2 | Tavily | `TAVILY_API_KEY` | |
| 3 | Exa | `EXA_API_KEY`, or keyless | Hosted MCP; keyless is throttled per IP |
| 4 | Firecrawl | `FIRECRAWL_API_KEY`, or keyless | Hosted MCP endpoint; keyless allowance per IP per day |
| 5 | Keenable | `KEENABLE_API_KEY`, or keyless | Own crawler and index; keyless limit is per IP |
| 6 | TinyFish | `TINYFISH_API_KEY`, or keyless | Hosted MCP; needs the access-mode header, search only |
| 7 | ddgs | local Python + `ddgs` package | DuckDuckGo via browser TLS impersonation |
| 8 | DuckDuckGo Lite | — | In-process scrape; often bot-challenged |
| 9 | Google News RSS | — | Keyless, dated |
| 10 | Wikipedia | — | Labelled reference fallback |

## Firecrawl goes over MCP

Firecrawl is called through its hosted MCP endpoint
(`https://mcp.firecrawl.dev/v2/mcp`, tools `firecrawl_search` and
`firecrawl_scrape`) rather than the REST API — the same endpoint OpenCode uses.
`mcp.ts` is a minimal streamable-HTTP client: one `initialize` per URL, then
`tools/call`, parsing either `application/json` or a single SSE frame, and
echoing an `Mcp-Session-Id` when a server issues one.

Keyless needs no auth header. The server owns the allowance, so the extension
counts nothing locally:

- **HTTP 429** → parked for `Retry-After`, or 60 s when the server does not say.
- **Tool-level error** saying the daily keyless limit was reached → parked until
  the next UTC midnight. This arrives as `isError` prose, not a status code, so
  the wording is matched (`daily limit`, `credits ran out`, `allowance`, `quota`).
- **401 / 402 / 403** → parked for 15 minutes; a rejected key will not fix itself
  quickly, but it need not disable the provider for the whole session.
- **Network or 5xx** → no park; the next call may work.

A parked provider is skipped by the chain, and the next provider answers. Nothing
is disabled for the lifetime of the process.

## Exa

Exa's hosted MCP (`https://mcp.exa.ai/mcp`) is free without a key, and the
`?tools=` query selects what a session offers: `web_search_exa` alone, or
`web_search_advanced_exa` alone, or both plus `web_fetch_exa` when no `?tools=`
is sent. The server is **stateful** — `initialize` returns `Mcp-Session-Id`,
which `mcp.ts` echoes on every later request — so each tool set gets its own
session.

The two tools answer differently, and both shapes are parsed:

- `web_search_exa` (keyless) returns **formatted text blocks** — `Title:`,
  `URL:`, then `Text:` or `Highlights:`. Metadata is read from the block header
  only, so a quoted `Author:` line inside page text is not taken as the source's.
  It also requires an `objective` argument.
- `web_search_advanced_exa` (keyed) returns **Exa's search JSON** and accepts
  domain, date, highlight and summary filters.

Keyless search is throttled per IP; a 429 parks the provider for `Retry-After`
or 60 s, and the chain moves on.

## TinyFish

TinyFish is free without a card — 30 searches/min, 500/hour, 12,000/day — but the
hosted MCP server answers `401 Unauthorized: Valid OAuth Bearer token required`
unless the request carries **`X-TinyFish-Access-Mode: keyless`**. With that header
the `search` tool works with no account; the tool set (`fetch`, browser automation)
opens up only with an API key. Keyed calls also require the `Mcp-Session-Id` from
`initialize` to be echoed back, which `mcp.ts` does for every request.

The tool takes no result count — it returns a page of 10 and paginates with `page`
— so `tinyfishSearch` walks pages until it has what was asked for. Results carry
`title`, `snippet`, `url` and a `date`.

## Fetch fallbacks

`web_fetch` tries a plain HTTP request first. When that cannot read the page —
network error, non-200, or a 200 that is a client-rendered shell — it tries, in
order:

1. **Firecrawl** — real browser render (`firecrawl_scrape`)
2. **Keenable** — live read from its own fetch path (`retrieval.max_age_hours: 0`)
3. **`r.jina.ai`** reader proxy

A **Cloudflare managed challenge** (403 with `cf-mitigated: challenge`) is retried
once with a different user agent before any fallback is used: the edge often
serves the real page to a client that stops looking like a browser. That costs no
credits.

Pass `render: true` to skip the plain request and start at that chain.

## Environment

| Variable | Default | Notes |
|---|---|---|
| `EXA_API_KEY` | — | `x-api-key`; switches the session to the advanced tool, which returns JSON and accepts filters |
| `EXA_MCP_URL` | `https://mcp.exa.ai/mcp` | |
| `EXA_OBJECTIVE` | a fixed sentence | Sent as the basic tool's required `objective` |
| `FIRECRAWL_API_KEY` | — | `Authorization: Bearer …`. Free plan: 1,000 credits, 10 req/min on search and scrape |
| `FIRECRAWL_MCP_URL` | `https://mcp.firecrawl.dev/v2/mcp` | Override for a self-hosted or proxied MCP endpoint |
| `FIRECRAWL_OBJECTIVE` | a fixed sentence | The hosted tools require an `objective`; an extension sees no conversation, so a stable one is sent |
| `KEENABLE_API_KEY` | — | `X-API-Key: keen_…`; moves calls to `/v1/search` and `/v1/fetch`. Free tier: 100,000 requests/month, then $4 per 1,000 |
| `KEENABLE_APP_TITLE` | `Pi Coding Agent` | Required on keyless `/public` paths, or the API answers 400 |
| `KEENABLE_SNIPPET_MAX` | 600 | Keenable accepts 180–10,000 (`snippet_max_length`) |
| `KEENABLE_API_BASE` | `https://api.keenable.ai` | |
| `TINYFISH_API_KEY` | — | `X-API-Key`; unlocks the full tool set and higher limits |
| `TINYFISH_MCP_URL` | `https://agent.tinyfish.ai/mcp` | |
| `TINYFISH_PURPOSE` | a fixed sentence | Sent as the tool's `purpose`, which it ranks results against |
| `DDGS_PYTHON` | bundled `.venv` | Interpreter path, or a bare command on PATH |
| `DDGS_BACKEND` | `auto` | ddgs engine selection |
| `DDGS_REGION` | — | e.g. `us-en` |

Read lazily, so a value set after load still applies.

## Keyless allowances

Both services are free without a key but rationed per IP, and the caps can be
exhausted mid-session:

- **Firecrawl** — daily cap on requests *and* credits, unpublished, resets 00:00
  UTC. Exhaustion is announced in the tool's error text and parks the provider
  until the reset.
- **Keenable** — per-IP limit shared with other traffic from the address. A 429
  with `Retry-After ≤ 10s` is waited out once; otherwise the provider is parked.
  `402` (out of credits) and `401/403` park it for 15 minutes.
- **TinyFish** — free tier without a card: 30 searches/min, 500/hour, 12,000/day.
  A 429 parks it for `Retry-After` or 60 s; 401/403 park it for 15 minutes.
- **Exa** — keyless MCP search is throttled per IP. A 429 parks it for
  `Retry-After` or 60 s; 401/403 park it for 15 minutes.

Neither service is ever signed up for on the user's behalf.

Keenable's API is strict about parameter names and answers a 400 that names the
fix. Search takes `query`, `mode`, `snippet_max_length`, `max_results`,
`published_*`, `site`, … Fetch takes a nested body:
`{ urls: [...], content: { max_chars }, retrieval: { max_age_hours } }`.

## MCP servers in Pi

MCP tools are registered separately as `mcp__<server>__<tool>`, so a server never
routes this extension's `web_search` — the model sees both and picks one. A server
is only worth registering for a capability the chain lacks, or for agents that do
not load this extension.

Only **firecrawl** is registered (`~/.pi/agent/mcp.json`), for `firecrawl_parse`,
which no provider here offers:

```bash
pi mcp add firecrawl --url https://mcp.firecrawl.dev/v2/mcp --exposure deferred
pi mcp list
```

Keenable and TinyFish were registered earlier and then removed: their MCP tools
duplicate providers 5 and 6 here, and the keyless caps are per IP, so calling the
same service through both doors spends one allowance twice. Each registered server
also costs a line in the system prompt. `deferred` keeps a server out of the tool
list until `tool_search` loads it; `--exposure direct` declares it on every
request, and Pi then waits up to 10 s for it at the first prompt.

## ddgs setup

The bundled virtualenv lives at `.venv/` inside this directory. Recreate it with:

```bash
python -m venv .venv
.venv/Scripts/python -m pip install ddgs      # Windows
.venv/bin/python -m pip install ddgs          # macOS / Linux
```

If no interpreter with `ddgs` is found the provider is skipped silently, never
an error. ddgs is the flakiest link here: DuckDuckGo rate limits this machine
intermittently, `backend=duckduckgo` is blocked outright, and Bing ad links and
Google `/go/` redirects are filtered out of the results.

## Files

- `index.ts` — tool registration and result formatting
- `search.ts` — provider registry and fallback chain
- `fetch.ts` — HTTP fetch, HTML→markdown/text, Cloudflare retry, render fallbacks
- `mcp.ts` — minimal streamable-HTTP MCP client (initialize + tools/call)
- `cooldown.ts` — shared per-provider cooldown windows
- `exa.ts` — Exa over MCP: keyless text blocks and keyed JSON, cooldowns
- `firecrawl.ts` — Firecrawl over MCP: search, scrape, allowance handling
- `keenable.ts` — Keenable v1 REST client: search, live fetch, cooldowns
- `tinyfish.ts` — TinyFish over MCP: keyless search with access-mode header
- `ddgs.ts` — ddgs subprocess client with interpreter probing