// Web search providers, modeled on OpenCode's websearch tool design:
// a provider registry with fallback, unified result shape, and mapped errors.
// Keyed providers (Brave, Tavily) are used when their API key is present in the
// environment; Firecrawl and Keenable work keyless within their allowances;
// ddgs and DuckDuckGo are the local, keyless last resorts.

import { exaAvailable, exaSearch } from "./exa.ts";
import { firecrawlAvailable, firecrawlSearch } from "./firecrawl.ts";
import { ddgsAvailable, ddgsSearch } from "./ddgs.ts";
import { keenableAvailable, keenableSearch } from "./keenable.ts";
import { tinyfishAvailable, tinyfishSearch } from "./tinyfish.ts";

export interface SearchHit {
  url: string;
  title?: string;
  content?: string;
  published?: string;
}

export interface SearchResult {
  provider: string;
  results: SearchHit[];
}

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

const httpError = (provider: string, status: number) => {
  if (status === 429) return new Error(`Web search rate limited (HTTP 429) via ${provider}`);
  if (status === 401 || status === 403) return new Error(`Web search authentication failed (HTTP ${status}) via ${provider}`);
  return new Error(`Web search request failed (HTTP ${status}) via ${provider}`);
};

async function brave(query: string, num: number, signal?: AbortSignal): Promise<SearchResult> {
  const key = process.env.BRAVE_API_KEY;
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${num}`;
  const res = await fetch(url, {
    headers: { "X-Subscription-Token": key!, Accept: "application/json" },
    signal,
  });
  if (!res.ok) throw httpError("brave", res.status);
  const data = (await res.json()) as { web?: { results?: Array<Record<string, string>> } };
  const results = (data.web?.results ?? []).slice(0, num).map((r) => ({
    url: r.url,
    title: r.title,
    content: r.description,
    published: r.age,
  }));
  return { provider: "brave", results };
}

async function tavily(query: string, num: number, signal?: AbortSignal): Promise<SearchResult> {
  const key = process.env.TAVILY_API_KEY;
  const res = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_key: key, query, max_results: num, search_depth: "basic" }),
    signal,
  });
  if (!res.ok) throw httpError("tavily", res.status);
  const data = (await res.json()) as { results?: Array<Record<string, string>> };
  const results = (data.results ?? []).slice(0, num).map((r) => ({
    url: r.url,
    title: r.title,
    content: r.content,
    published: r.published_date,
  }));
  return { provider: "tavily", results };
}

// Both keyless endpoints rotate variants / rate-limit per request, so a single
// miss is not a real miss: retry briefly before declaring failure.
async function withRetry<T>(fn: () => Promise<T>, attempts = 3, delayMs = 400): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") throw err;
      last = err;
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, delayMs * (i + 1)));
    }
  }
  throw last;
}

const stripTags = (html: string) => html.replace(/<[^>]*>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();

// Keyless secondary: the lite endpoint, when it does not hand out a challenge.
async function duckduckgoOnce(query: string, num: number, signal?: AbortSignal): Promise<SearchResult> {
  const res = await fetch(`https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`, {
    headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9" },
    signal,
  });
  const html = await res.text();
  if (res.status === 202 || !/class="[^"]*result/.test(html)) {
    throw new Error(`DuckDuckGo served a bot challenge (HTTP ${res.status})`);
  }

  const links: Array<{ url: string; title: string }> = [];
  const snippets: string[] = [];
  // Attribute order varies between served variants, so pull each attribute out
  // of the opening tag separately instead of assuming an order.
  for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)) {
    const attrs = m[1];
    const cls = (attrs.match(/class="([^"]*)"/) ?? [])[1] ?? "";
    if (!cls.includes("result")) continue;
    const href = (attrs.match(/href="([^"]*)"/) ?? [])[1] ?? "";
    const uddg = href.match(/[?&]uddg=([^&]+)/);
    const url = uddg ? decodeURIComponent(uddg[1]) : href;
    if (/^https?:\/\//i.test(url)) links.push({ url, title: stripTags(m[2]) });
  }
  const snippetRe = /class="[^"]*snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:td|div|span)>/g;
  for (const m of html.matchAll(snippetRe)) snippets.push(stripTags(m[1]));

  const results: SearchHit[] = [];
  for (let i = 0; i < links.length && results.length < num; i++) {
    results.push({ url: links[i].url, title: links[i].title || links[i].url, content: snippets[i] });
  }
  return { provider: "duckduckgo", results };
}

// Google News RSS: keyless, stable, and dated — the best keyless source for
// current-events queries where the general indexes bot-wall.
async function googleNews(query: string, num: number, signal?: AbortSignal): Promise<SearchResult> {
  const res = await fetch(`https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-US`, {
    headers: { "User-Agent": UA },
    signal,
  });
  if (!res.ok) throw httpError("google-news", res.status);
  const body = await res.text();
  const results: SearchHit[] = [];
  for (const item of body.match(/<item>[\s\S]*?<\/item>/g) ?? []) {
    const title = stripTags((item.match(/<title>([\s\S]*?)<\/title>/) ?? [])[1] ?? "");
    const link = ((item.match(/<link>([\s\S]*?)<\/link>/) ?? [])[1] ?? "").trim();
    const pub = (item.match(/<pubDate>([\s\S]*?)<\/pubDate>/) ?? [])[1];
    const desc = stripTags((item.match(/<description>([\s\S]*?)<\/description>/) ?? [])[1] ?? "");
    if (!title || !link) continue;
    results.push({
      url: link,
      title,
      content: desc || undefined,
      published: pub ? new Date(pub).toISOString() : undefined,
    });
    if (results.length >= num) break;
  }
  if (results.length === 0) throw new Error("Google News returned no items");
  return { provider: "google-news", results };
}

// Guaranteed-stable reference fallback: every major keyless web index bot-walls
// this network, so when nothing else answers we fall back to Wikipedia, which is
// real, stable and keyless. Labelled so the model knows its provenance.
async function wikipedia(query: string, num: number, signal?: AbortSignal): Promise<SearchResult> {
  const head = { "User-Agent": UA, signal };
  const open = await fetch(
    `https://en.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(query)}&limit=${num}&format=json`,
    head,
  );
  if (open.ok) {
    const data = (await open.json()) as string[][];
    const [, titles, descriptions, urls] = data;
    const results: SearchHit[] = (urls ?? []).map((url, i) => ({ url, title: titles?.[i], content: descriptions?.[i] }));
    if (results.length) return { provider: "wikipedia", results };
  }
  // Opensearch is prefix-strict; full-text search catches the rest, but only
  // hits whose title actually carries a query token, so the fallback stays relevant.
  // MediaWiki ANDs search terms by default, so a long query can match nothing;
  // retry with the lead token before giving up.
  const tokens = query.toLowerCase().split(/\W+/).filter((t) => t.length > 3);
  const lead = tokens[0] ?? query;
  const results: SearchHit[] = [];
  for (const term of [query, lead]) {
    const res = await fetch(
      `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(term)}&srlimit=${num * 3}&format=json`,
      head,
    );
    if (!res.ok) throw httpError("wikipedia", res.status);
    const data = (await res.json()) as { query?: { search?: Array<{ title: string; snippet: string }> } };
    for (const hit of data.query?.search ?? []) {
      if (!tokens.some((t) => hit.title.toLowerCase().includes(t))) continue;
      results.push({
        url: `https://en.wikipedia.org/wiki/${encodeURIComponent(hit.title.replace(/ /g, "_"))}`,
        title: hit.title,
        content: stripTags(hit.snippet),
      });
      if (results.length >= num) break;
    }
    if (results.length) break;
    if (term === lead) break;
  }
  return { provider: "wikipedia", results };
}

export async function searchWeb(query: string, num: number, signal?: AbortSignal): Promise<SearchResult> {
  const chain: Array<(q: string, n: number, s?: AbortSignal) => Promise<SearchResult>> = [];
  if (process.env.BRAVE_API_KEY) chain.push(brave);
  if (process.env.TAVILY_API_KEY) chain.push(tavily);
  // Exa is a purpose-built search index and its MCP is free without a key,
  // though keyless search is throttled per IP. A limit parks it for a window.
  if (exaAvailable())
    chain.push(async (q, n, s) => ({ provider: "exa", results: await exaSearch(q, n, s) }));
  // Firecrawl sits above the keyless scrapers: its index answers real queries,
  // while DuckDuckGo and Google bot-wall this network. A rate limit or rejected
  // credential parks it for a window instead of disabling it for the session.
  if (firecrawlAvailable())
    chain.push(async (q, n, s) => ({ provider: "firecrawl", results: await firecrawlSearch(q, n, s) }));
  // Keenable has its own crawler and index and is keyless by default; the same
  // cooldown rule applies, so one 429 costs a window rather than the provider.
  if (keenableAvailable())
    chain.push(async (q, n, s) => ({ provider: "keenable", results: await keenableSearch(q, n, s) }));
  // TinyFish is free without a card (30 searches/min, 500/hour, 12,000/day) and
  // needs only the keyless access-mode header. Keyless exposes search alone.
  if (tinyfishAvailable())
    chain.push(async (q, n, s) => ({ provider: "tinyfish", results: await tinyfishSearch(q, n, s) }));
  // ddgs drives DuckDuckGo through a local Python interpreter with browser TLS
  // impersonation, which reaches the index the in-process scraper cannot.
  if (ddgsAvailable()) chain.push((q, n, s) => ddgsSearch(q, n, s));
  chain.push(
    (q, n, s) => withRetry(() => duckduckgoOnce(q, n, s)),
    (q, n, s) => withRetry(() => googleNews(q, n, s)),
    wikipedia,
  );

  let lastError: unknown;
  let lastEmpty: SearchResult | null = null;
  for (const provider of chain) {
    if (signal?.aborted) throw new Error("Web search cancelled");
    try {
      const result = await provider(query, num, signal);
      if (result.results.length > 0) return result;
      lastEmpty = result;
    } catch (err) {
      lastError = err;
    }
  }
  if (lastEmpty) return lastEmpty;
  throw lastError instanceof Error ? lastError : new Error("No search provider available");
}