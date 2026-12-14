// ddgs fallback: the `ddgs` metasearch library (Python). It reaches DuckDuckGo's
// index through `primp`, a Rust HTTP client that impersonates a real browser's
// TLS fingerprint — which is exactly what a plain fetch cannot do, and why the
// in-process DuckDuckGo Lite scraper gets bot-challenged on many networks.
//
// The library is not a Node dependency, so each query spawns an interpreter.
// Availability is probed once and cached: no interpreter with ddgs installed
// means the provider is simply skipped, never an error.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { SearchHit } from "./search.ts";

const EXT_DIR = dirname(fileURLToPath(import.meta.url));
const TIMEOUT_MS = 25_000;

const isWin = process.platform === "win32";
const venvPython = isWin ? join(EXT_DIR, ".venv", "Scripts", "python.exe") : join(EXT_DIR, ".venv", "bin", "python");

// DDGS_PYTHON names an interpreter (a path, or a bare command on PATH). Without
// it, try the bundled venv, then whatever python is on PATH.
function interpreters(): string[] {
  const list: string[] = [];
  const configured = process.env.DDGS_PYTHON?.trim();
  if (configured) list.push(configured);
  if (existsSync(venvPython)) list.push(venvPython);
  list.push(isWin ? "python" : "python3");
  return [...new Set(list)];
}

// Runs once per process. Prints the resolved interpreter or nothing.
const PROBE = "import ddgs, sys; sys.stdout.write(ddgs.__file__)";

const SCRIPT = `
import json, sys
from ddgs import DDGS

query, max_results, backend, region = sys.argv[1:5]
kwargs = {"max_results": int(max_results), "backend": backend}
if region:
    kwargs["region"] = region
print(json.dumps(DDGS().text(query, **kwargs)))
`;

let cachedInterpreter: string | null = null;
let probed = false;
let unavailableReason: string | null = null;

async function run(python: string, args: string[], signal?: AbortSignal, timeoutMs = TIMEOUT_MS): Promise<{ code: number; stdout: string; stderr: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(python, args, { windowsHide: true });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`ddgs timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    const onAbort = () => {
      child.kill("SIGKILL");
      reject(new Error("ddgs cancelled"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();

    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (err) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

async function resolveInterpreter(signal?: AbortSignal): Promise<string | null> {
  if (probed) return cachedInterpreter;
  probed = true;
  for (const python of interpreters()) {
    try {
      const res = await run(python, ["-c", PROBE], signal, 15_000);
      if (res.code === 0 && res.stdout.trim()) {
        cachedInterpreter = python;
        return cachedInterpreter;
      }
    } catch {
      /* not usable; try the next candidate */
    }
  }
  unavailableReason = "no Python interpreter with the ddgs package found";
  return null;
}

export function ddgsAvailable(): boolean {
  if (unavailableReason) return false;
  // Not probed yet: assume available so the first call pays the probe.
  return probed ? cachedInterpreter !== null : interpreters().length > 0;
}

export function ddgsStatus(): { provider: string; interpreter?: string; unavailable?: string } {
  return { provider: "ddgs", interpreter: cachedInterpreter ?? undefined, unavailable: unavailableReason ?? undefined };
}

// ddgs mixes paid and wrapped links into organic results: a Bing ad click URL or
// a search-engine redirect is useless as a citation, so drop them.
const AD_OR_REDIRECT = /(?:^|\/)(?:aclick|url\?|ads\/|go\/v\d+\/)|(?:bing\.com\/aclick|google\.[^/]+\/url|duckduckgo\.com\/l\/)/i;

function isCitable(url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false;
  return !AD_OR_REDIRECT.test(url);
}

export async function ddgsSearch(query: string, num: number, signal?: AbortSignal): Promise<{ provider: string; results: SearchHit[] }> {
  const python = await resolveInterpreter(signal);
  if (!python) throw new Error(`ddgs unavailable: ${unavailableReason ?? "no interpreter"}`);

  const backend = process.env.DDGS_BACKEND?.trim() || "auto";
  const region = process.env.DDGS_REGION?.trim() || "";
  const res = await run(python, ["-c", SCRIPT, query, String(Math.min(Math.max(num, 1), 20)), backend, region], signal);

  if (res.code !== 0) {
    const tail = res.stderr.trim();
    // "No results found" is ddgs saying the index answered with nothing, not a
    // failure: report an empty result so the chain falls through quietly.
    if (/No results found/i.test(tail)) return { provider: "ddgs", results: [] };
    const reason = tail.split("\n").slice(-3).join(" ").slice(0, 300);
    throw new Error(`ddgs failed (exit ${res.code})${reason ? `: ${reason}` : ""}`);
  }

  let rows: Array<Record<string, unknown>>;
  try {
    rows = JSON.parse(res.stdout) as Array<Record<string, unknown>>;
  } catch {
    throw new Error(`ddgs returned unparseable output: ${res.stdout.slice(0, 200)}`);
  }

  const seen = new Set<string>();
  const results: SearchHit[] = [];
  for (const r of rows) {
    if (typeof r.href !== "string" || !isCitable(r.href) || seen.has(r.href)) continue;
    seen.add(r.href);
    results.push({
      url: r.href,
      title: typeof r.title === "string" && r.title ? r.title : r.href,
      content: typeof r.body === "string" ? r.body.replace(/\s+/g, " ").trim().slice(0, 600) : undefined,
    });
    if (results.length >= num) break;
  }

  return { provider: "ddgs", results };
}