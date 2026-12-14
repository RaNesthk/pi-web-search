# AGENTS.md — wiring `pi-web-search` into Pi

This repository is a Pi extension that registers two tools: `web_search` and
`web_fetch`. `web_search` walks a ten-provider fallback chain (Brave → Tavily →
Exa → Firecrawl → Keenable → TinyFish → ddgs → DuckDuckGo Lite → Google News →
Wikipedia) and returns the first provider that yields results. `web_fetch` reads
a URL, with render fallbacks (Firecrawl → Keenable → `r.jina.ai`) for pages that
block plain requests.

Every provider credential is read from an environment variable — **nothing is
hardcoded** — and the chain runs keyless out of the box. API keys only raise
limits; they are never required.

An agent wiring this extension should follow the steps below in order.

## 1. Place the extension

Copy this directory into Pi's global extensions folder, keeping the folder name
and the `index.ts` entry point:

    ~/.pi/agent/extensions/web-search/
      index.ts                          <- entry (exports the default factory)
      search.ts  fetch.ts  mcp.ts  cooldown.ts
      exa.ts  firecrawl.ts  keenable.ts  tinyfish.ts  ddgs.ts
      package.json  package-lock.json  README.md

Pi auto-discovers `~/.pi/agent/extensions/<dir>/index.ts`, so the folder name and
`index.ts` are what matter. **Do not rename `index.ts`** and do not nest the
modules deeper — discovery is one level deep.

## 2. Install the one npm dependency

The modules import `htmlparser2`. Install it **inside the extension directory**
(not the project root, not globally):

    cd ~/.pi/agent/extensions/web-search
    npm install

This creates `node_modules/` (gitignored — regenerate, never commit). Pi resolves
these imports automatically once `node_modules/` sits beside `package.json`.

## 3. (Optional) enable the `ddgs` provider

`ddgs` shells out to a Python interpreter that has the `ddgs` package. Without it
the provider is **silently skipped, never an error**, so this step is optional:

    python -m venv .venv
    .venv/Scripts/python -m pip install ddgs    # Windows
    .venv/bin/python -m pip install ddgs        # macOS / Linux

Point `DDGS_PYTHON` at a different interpreter if needed. `.venv/` is gitignored.

## 4. (Optional) register the Firecrawl MCP server

The extension already calls Firecrawl over its hosted MCP endpoint, so this is
optional. Registering it additionally exposes `firecrawl_parse`, which no
provider in the chain offers:

    pi mcp add firecrawl --url https://mcp.firecrawl.dev/v2/mcp --exposure deferred

Do **not** register Keenable or TinyFish as MCP servers: their MCP tools duplicate
chain providers 5 and 6, and the keyless caps are per-IP, so calling the same
service through both doors spends one allowance twice.

## 5. (Optional) raise limits with API keys

Set only the keys you have. The chain is fully functional without any of them:

    BRAVE_API_KEY  TAVILY_API_KEY  EXA_API_KEY
    FIRECRAWL_API_KEY  KEENABLE_API_KEY  TINYFISH_API_KEY

The full variable table (incl. `EXA_MCP_URL`, `KEENABLE_SNIPPET_MAX`,
`DDGS_BACKEND`, …) is in `README.md`. Variables are read lazily, so a value set
after load still applies.

## Verify the wiring

Restart Pi (or run `/reload`), then have the model call `web_search`. A result
shaped like `## [title](url)` with an optional `Published:` line means the chain
is live. If the tool errors, confirm `index.ts` exists in the extensions folder
and that `npm install` succeeded in that same folder.

## Rules for agents editing this repo

- Never commit `node_modules/` or `.venv/` — both are gitignored and regenerable.
- Never hardcode a credential; keys belong in environment variables only.
- Keep `index.ts` as the entry point and the module layout flat (one level deep).
- A rate-limited or rejected provider is **parked for a window, not disabled** —
  preserve that behavior when editing `cooldown.ts` and the provider modules.
- Do not add host-provided packages (`@earendil-works/*`, `typebox`) to
  `dependencies`; Pi supplies them. Only `htmlparser2` belongs there.