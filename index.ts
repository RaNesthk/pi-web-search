// Pi extension: native web search + web fetch tools.
// Mirrors OpenCode's tool design (query -> markdown result list with published
// dates; fetch with redirects, content-type gating and HTML->markdown conversion,
// plus OpenCode's Cloudflare user-agent swap). Providers: Brave/Tavily when their
// API keys are set, Firecrawl over its hosted MCP endpoint (keyless without a
// key), Keenable, ddgs, then DuckDuckGo Lite, Google News and Wikipedia. A
// rate-limited or rejected provider is parked for a window, not disabled.

import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { searchWeb, type SearchHit } from "./search.ts";
import { fetchWeb, type FetchFormat } from "./fetch.ts";

const YEAR = new Date().getFullYear();

export const NO_RESULTS = "No search results found. Please try a different query.";

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "web_search",
    label: "Web Search",
    description: `Search the web for current information beyond knowledge cutoff. Use the current year (${YEAR}) when searching for recent information or current events.

Results are markdown: a "## [title](url)" heading per hit with optional published date and snippet. Provider order with fallback: Brave (BRAVE_API_KEY), Tavily (TAVILY_API_KEY), Exa (EXA_API_KEY, or keyless over its hosted MCP endpoint), Firecrawl (FIRECRAWL_API_KEY, or keyless over its hosted MCP endpoint), Keenable, TinyFish (keyless with the access-mode header), ddgs, DuckDuckGo Lite, then Google News and Wikipedia as labelled reference fallbacks. A provider that rate-limits or rejects a credential is parked for a window and the next provider answers.`,
    parameters: Type.Object({
      query: Type.String({ description: "Web search query" }),
      num: Type.Optional(Type.Number({ description: "Maximum results to return (1-10, default 5)" })),
    }),
    async execute(_toolCallId, params, signal) {
      const num = Math.min(Math.max(params.num ?? 5, 1), 10);
      try {
        const { provider, results } = await searchWeb(params.query, num, signal);
        if (results.length === 0) {
          return { content: [{ type: "text", text: NO_RESULTS }], details: { provider, results: [] } };
        }
        const content = results
          .map((hit: SearchHit) => {
            const title = hit.title ?? hit.url;
            // A provider placeholder must not render as "Invalid Date".
            const stamp = hit.published ? Date.parse(hit.published) : Number.NaN;
            const published = Number.isFinite(stamp) ? `\nPublished: ${new Date(stamp).toISOString()}` : "";
            return `## [${title}](${hit.url})${published}${hit.content ? `\n\n${hit.content}` : ""}`;
          })
          .join("\n\n");
        return { content: [{ type: "text", text: content }], details: { provider, results } };
      } catch (err) {
        return {
          content: [{ type: "text", text: `Unable to search the web for ${params.query}: ${message(err)}` }],
          details: { provider: "none", results: [] },
          isError: true,
        };
      }
    },
  });

  pi.registerTool({
    name: "web_fetch",
    label: "Web Fetch",
    description: `Fetch content from an HTTP or HTTPS URL and return it as text, markdown (default), or HTML. Read-only. Follows up to 10 redirects; rejects URLs with credentials, images, and non-textual content types.

For pages that need JavaScript or that block plain requests, set render: true to read through the rendering fallbacks (Firecrawl browser render, then a live Keenable read, then the reader proxy). Pages that answer 200 but render client-side are also retried automatically, and a Cloudflare challenge is retried once with a different user agent before the fallbacks are used.`,
    parameters: Type.Object({
      url: Type.String({ description: "The HTTP or HTTPS URL to fetch content from" }),
      format: Type.Optional(
        Type.Union(
          [Type.Literal("text"), Type.Literal("markdown"), Type.Literal("html")],
          { description: "Return format; defaults to markdown" },
        ),
      ),
      timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (1-120, default 30)" })),
      render: Type.Optional(Type.Boolean({ description: "Skip the plain request and read through the rendering fallbacks (Firecrawl, Keenable, reader proxy)" })),
    }),
    async execute(_toolCallId, params, signal) {
      try {
        const format = (params.format ?? "markdown") as FetchFormat;
        const { contentType, output } = await fetchWeb(params.url, format, params.timeout, signal, params.render ?? false);
        return { content: [{ type: "text", text: output }], details: { contentType } };
      } catch (err) {
        return {
          content: [{ type: "text", text: `Unable to fetch ${params.url}: ${message(err)}` }],
          details: {},
          isError: true,
        };
      }
    },
  });
}