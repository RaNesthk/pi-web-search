// Web fetch, modeled on OpenCode's webfetch tool: http(s)-only URLs without
// credentials, manual redirect cap, content-type gating, bounded body, and
// HTML -> markdown/text conversion.

import { DomHandler, Parser } from "htmlparser2";
import { firecrawlAvailable, firecrawlScrape } from "./firecrawl.ts";
import { keenableAvailable, keenableFetch } from "./keenable.ts";

export type FetchFormat = "text" | "markdown" | "html";

export const MAX_RESPONSE_BYTES = 1_500_000;
export const DEFAULT_TIMEOUT_SECONDS = 30;
export const MAX_TIMEOUT_SECONDS = 120;
export const MAX_REDIRECTS = 10;
// Below this much extracted text a page is probably a client-rendered shell.
export const MIN_RENDERED_CHARS = 200;

const UA = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; PiHub-User/1.0";
// Cloudflare's managed challenge sometimes passes when the client stops looking
// like a browser, so a challenge triggers one retry with this plain agent string.
const CHALLENGE_UA = "PiHub-User/1.0 (+web fetch)";

// Cloudflare signals a managed challenge with a 403 plus this response header.
function isCloudflareChallenge(res: Response): boolean {
  return res.status === 403 && res.headers.get("cf-mitigated") === "challenge";
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const SKIP_TAGS = new Set(["script", "style", "noscript", "iframe", "object", "embed", "svg", "head", "meta", "link"]);

function assertHttpUrl(url: URL) {
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("URL must use http:// or https://");
  if (url.username || url.password) throw new Error("URL must not include credentials");
}

function essence(contentType: string) {
  return contentType.split(";")[0].trim().toLowerCase();
}

function isTextual(mime: string) {
  if (!mime) return true;
  return /^(text\/|application\/(json|xml|javascript|ecmascript|xhtml\+xml|yaml|csv|markdown)|\+json|\+xml)/.test(mime);
}

function acceptHeader(format: FetchFormat) {
  switch (format) {
    case "markdown":
      return "text/markdown;q=1.0, text/x-markdown;q=0.9, text/plain;q=0.8, text/html;q=0.7, */*;q=0.1";
    case "text":
      return "text/plain;q=1.0, text/markdown;q=0.9, text/html;q=0.8, */*;q=0.1";
    default:
      return "text/html;q=1.0, application/xhtml+xml;q=0.9, text/plain;q=0.8, text/markdown;q=0.7, */*;q=0.1";
  }
}

async function collectBody(res: Response, signal: AbortSignal | undefined, cap: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > cap) throw new Error(`Response too large (exceeds ${cap} byte limit)`);
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > cap) throw new Error(`Response too large (exceeds ${cap} byte limit)`);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > cap) {
        await reader.cancel();
        throw new Error(`Response too large (exceeds ${cap} byte limit)`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

interface Node {
  name?: string;
  attribs?: Record<string, string>;
  children?: Node[];
  data?: string;
}

function parseDom(html: string): Node[] {
  const handler = new DomHandler();
  const parser = new Parser(handler);
  parser.write(html);
  parser.end();
  return handler.dom as Node[];
}

function textOf(nodes: Node[]): string {
  let out = "";
  const walk = (list: Node[]) => {
    for (const n of list) {
      if (n.data !== undefined) out += n.data;
      else if (n.children && !SKIP_TAGS.has(n.name ?? "")) walk(n.children);
    }
  };
  walk(nodes);
  return out;
}

function htmlToText(html: string) {
  return textOf(parseDom(html)).replace(/[ \t]+/g, " ").trim();
}

function inline(nodes: Node[]): string {
  let out = "";
  for (const n of nodes) {
    if (n.data !== undefined) {
      out += n.data;
      continue;
    }
    const name = n.name ?? "";
    if (SKIP_TAGS.has(name)) continue;
    const kids = () => inline(n.children ?? []);
    if (name === "strong" || name === "b") {
      const t = kids();
      if (t) out += `**${t}**`;
    } else if (name === "em" || name === "i") {
      const t = kids();
      if (t) out += `*${t}*`;
    } else if (name === "code") {
      const t = kids();
      if (t) out += `\`${t}\``;
    } else if (name === "a") {
      const t = kids();
      const href = n.attribs?.href ?? "";
      out += href ? `[${t}](${href})` : t;
    } else if (name === "img") {
      out += `![${n.attribs?.alt ?? ""}](${n.attribs?.src ?? ""})`;
    } else if (name === "br") {
      out += "\n";
    } else {
      out += kids();
    }
  }
  return out.replace(/[ \t\n]+/g, " ").trim();
}

function htmlToMarkdown(html: string): string {
  const dom = parseDom(html);
  const parts: string[] = [];

  const walk = (list: Node[], listDepth = 0, ordered = false) => {
    let index = 0;
    for (const n of list) {
      if (n.data !== undefined) {
        const t = n.data.replace(/\s+/g, " ").trim();
        if (t) parts.push(t);
        continue;
      }
      const name = n.name ?? "";
      if (SKIP_TAGS.has(name)) continue;
      if (/^h[1-6]$/.test(name)) {
        parts.push(`${"#".repeat(Number(name[1]))} ${inline(n.children ?? [])}`);
      } else if (name === "p") {
        parts.push(inline(n.children ?? []));
      } else if (name === "br") {
        parts.push("");
      } else if (name === "pre") {
        parts.push(`\`\`\`\n${textOf(n.children ?? []).trim()}\n\`\`\``);
      } else if (name === "ul" || name === "ol") {
        walk(n.children ?? [], listDepth + 1, name === "ol");
      } else if (name === "li") {
        index++;
        const marker = ordered ? `${index}.` : "-";
        parts.push(`${"  ".repeat(listDepth)}${marker} ${inline(n.children ?? [])}`);
      } else if (name === "blockquote") {
        const saved = parts.length;
        walk(n.children ?? [], listDepth, ordered);
        for (const quoted of parts.splice(saved)) parts.push(`> ${quoted}`);
      } else if (name === "table" || name === "thead" || name === "tbody" || name === "tr" || name === "td" || name === "th") {
        walk(n.children ?? [], listDepth);
      } else {
        walk(n.children ?? [], listDepth, ordered);
      }
    }
  };
  walk(dom);
  return parts.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
}

// Keyless reader proxy: fetches from its own IP and returns markdown, so bot
// walls that block direct requests still yield readable content.
async function viaJina(url: string, signal?: AbortSignal): Promise<string | null> {
  try {
    const res = await fetch(`https://r.jina.ai/${url}`, { headers: { "User-Agent": UA }, signal });
    if (!res.ok) return null;
    const body = await collectBody(res, signal, MAX_RESPONSE_BYTES);
    return new TextDecoder().decode(body);
  } catch {
    return null;
  }
}

// Firecrawl runs a real browser, so it is the stronger fallback: it renders JS
// and routes past anti-bot walls. Keyless use is limited per IP by the server,
// and a limit parks the provider for a window rather than disabling it.
async function viaFirecrawl(url: string, signal?: AbortSignal, timeoutMs?: number): Promise<string | null> {
  if (!firecrawlAvailable()) return null;
  try {
    const { markdown } = await firecrawlScrape(url, { signal, timeoutMs });
    return markdown || null;
  } catch {
    return null;
  }
}

// Client-rendered shells return a valid 200 with almost no text: the markup is
// there, the content is not. Detecting that lets us re-fetch through a browser
// instead of handing back an empty page.
const CLIENT_RENDER_MARKERS = /id="(?:root|app|__next)"|data-reactroot|window\.__NUXT__|__NEXT_DATA__|<noscript>[\s\S]{0,400}javascript/i;

function looksClientRendered(html: string): boolean {
  return CLIENT_RENDER_MARKERS.test(html);
}

// A page is thin when the extractor found almost no prose and the markup says
// why: the content is rendered client-side, after this response.
function thinPage(html: string, format: FetchFormat, markdown: string): boolean {
  const extracted = format === "markdown" ? markdown : htmlToText(html);
  return extracted.length < MIN_RENDERED_CHARS && looksClientRendered(html);
}

// Everything tried when a plain request cannot read a page, in order of how well
// it fits: Firecrawl renders in a real browser, Keenable reads the page live from
// its own fetch path, and the reader proxy is the last resort. Each returns null
// when it cannot help, so the caller falls through instead of failing.
async function viaRenderFallback(
  url: string,
  signal: AbortSignal | undefined,
  timeoutMs?: number,
): Promise<{ contentType: string; output: string } | null> {
  const rendered = await viaFirecrawl(url, signal, timeoutMs);
  if (rendered !== null) return { contentType: "text/markdown (via firecrawl render)", output: rendered };

  if (keenableAvailable()) {
    try {
      const { content } = await keenableFetch(url, { live: true, signal });
      return { contentType: "text/markdown (via keenable)", output: content };
    } catch {
      /* fall through to the reader proxy */
    }
  }

  const proxied = await viaJina(url, signal);
  if (proxied !== null) return { contentType: "text/markdown (via reader proxy)", output: proxied };
  return null;
}

export async function fetchWeb(
  url: string,
  format: FetchFormat = "markdown",
  timeoutSeconds?: number,
  signal?: AbortSignal,
  render = false,
): Promise<{ contentType: string; output: string }> {
  let current = url.split("#")[0];
  assertHttpUrl(new URL(current));

  const timeout = Math.min(Math.max(timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS, 1), MAX_TIMEOUT_SECONDS);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error("Request timed out")), timeout * 1000);
  const onAbort = () => ac.abort(signal?.reason ?? new Error("Web fetch cancelled"));
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();

  try {
    // Explicit render request: skip the plain request and read through the
    // rendering fallbacks straight away.
    if (render) {
      const rendered = await viaRenderFallback(current, ac.signal, timeout * 1000);
      if (rendered !== null) return rendered;
    }

    let redirects = 0;
    let userAgent = UA;
    let uaSwapped = false;
    for (;;) {
      let res: Response;
      try {
        res = await fetch(current, {
          headers: { "User-Agent": userAgent, Accept: acceptHeader(format), "Accept-Language": "en-US,en;q=0.9" },
          redirect: "manual",
          signal: ac.signal,
        });
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") throw err;
        const fallback = await viaRenderFallback(current, ac.signal, timeout * 1000);
        if (fallback !== null) return fallback;
        throw err;
      }
      if (REDIRECT_STATUSES.has(res.status)) {
        const location = res.headers.get("location");
        if (!location) throw new Error(`Redirect without location (HTTP ${res.status})`);
        if (redirects >= MAX_REDIRECTS) throw new Error(`Too many redirects (more than ${MAX_REDIRECTS})`);
        const next = new URL(location, current);
        assertHttpUrl(next);
        next.hash = "";
        current = next.href;
        redirects++;
        continue;
      }
      // A Cloudflare challenge is worth one retry with a different agent before
      // spending a credit on the rendering fallbacks.
      if (isCloudflareChallenge(res) && !uaSwapped) {
        uaSwapped = true;
        userAgent = CHALLENGE_UA;
        continue;
      }
      if (!res.ok) {
        const fallback = await viaRenderFallback(current, ac.signal, timeout * 1000);
        if (fallback !== null) return fallback;
        throw new Error(`HTTP ${res.status}`);
      }

      const contentType = res.headers.get("content-type") || "";
      const mime = essence(contentType);
      if (mime.startsWith("image/") && mime !== "image/svg+xml")
        throw new Error(`Unsupported fetched image content type: ${mime}`);
      if (!isTextual(mime)) throw new Error(`Unsupported fetched file content type: ${mime}`);

      const body = await collectBody(res, ac.signal, MAX_RESPONSE_BYTES);
      const content = new TextDecoder().decode(body);
      if (!contentType.includes("text/html")) return { contentType, output: content };
      if (format === "html") return { contentType, output: content };

      const markdown = htmlToMarkdown(content);
      if ((format === "markdown" || format === "text") && thinPage(content, format, markdown)) {
        const fallback = await viaRenderFallback(current, ac.signal, timeout * 1000);
        if (fallback !== null) return fallback;
      }
      if (format === "markdown") return { contentType, output: markdown };
      return { contentType, output: htmlToText(content) };
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}