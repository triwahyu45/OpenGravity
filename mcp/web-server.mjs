#!/usr/bin/env node
/**
 * ORBIT Free Web Search + Headless Playwright Browser MCP Server (stdio JSON-RPC 2.0)
 * 100% FREE, 0 API keys, 0 HTTP 402, Headless Chromium via local Python Playwright.
 */
import readline from "node:readline";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";

const PYTHON_BIN = process.env.ORBIT_PYTHON || "python";

function stripHtml(html) {
  return String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function decodeXml(s) {
  return String(s || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

async function freeWebSearch(query, limit = 6) {
  const results = [];
  // Primary: Bing RSS XML (HTTP 200, 0 API keys, 0 CAPTCHA, 0 HTTP 402)
  try {
    const url = `https://www.bing.com/search?format=rss&q=${encodeURIComponent(query)}`;
    const res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
        "Accept-Language": "en-US,en;q=0.9,id;q=0.8",
      },
      signal: AbortSignal.timeout(15000),
    });
    if (res.ok) {
      const xml = await res.text();
      const itemRe = /<item>([\s\S]*?)<\/item>/gi;
      let m;
      while ((m = itemRe.exec(xml)) !== null && results.length < limit) {
        const block = m[1];
        const title = decodeXml(block.match(/<title>([\s\S]*?)<\/title>/i)?.[1]);
        const link = decodeXml(block.match(/<link>([\s\S]*?)<\/link>/i)?.[1]);
        const snippet = decodeXml(block.match(/<description>([\s\S]*?)<\/description>/i)?.[1]);
        if (title && link.startsWith("http")) {
          results.push({ title, url: link, snippet });
        }
      }
    }
  } catch {
    // Fall through to Wikipedia OpenSearch fallback
  }

  if (results.length === 0) {
    try {
      const wUrl = `https://en.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(query)}&limit=${limit}&format=json`;
      const res = await fetch(wUrl, { signal: AbortSignal.timeout(10000) });
      if (res.ok) {
        const [, titles = [], descs = [], urls = []] = await res.json();
        for (let i = 0; i < titles.length && results.length < limit; i++) {
          results.push({ title: titles[i], url: urls[i], snippet: descs[i] || "" });
        }
      }
    } catch {}
  }
  return results;
}

function runPlaywrightPython(pyCode, argsJson) {
  const out = execFileSync(PYTHON_BIN, ["-B", "-c", pyCode, argsJson], {
    encoding: "utf8",
    timeout: 45000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  return out.trim();
}

const PW_READ_PY = `
import sys, json
from playwright.sync_api import sync_playwright
cfg = json.loads(sys.argv[1])
with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    page = b.new_page(viewport={"width": 1280, "height": 800})
    page.goto(cfg["url"], wait_until="domcontentloaded", timeout=25000)
    page.wait_for_timeout(int(cfg.get("wait_ms", 1800)))
    title = page.title()
    text = page.evaluate("() => (document.body && document.body.innerText) ? document.body.innerText : ''")
    b.close()
print(json.dumps({"url": cfg["url"], "title": title, "text": text[:14000]}, ensure_ascii=False))
`;

const PW_SHOT_PY = `
import sys, json, os
from playwright.sync_api import sync_playwright
cfg = json.loads(sys.argv[1])
vp = {"width": 390, "height": 844} if cfg.get("viewport") == "mobile" else {"width": 1440, "height": 900}
out_path = cfg["out_path"]
os.makedirs(os.path.dirname(out_path), exist_ok=True)
errors, failed_reqs = [], []
with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    page = b.new_page(viewport=vp)
    page.on("console", lambda m: errors.append(f"console.{m.type}: {m.text}") if m.type == "error" else None)
    page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))
    page.on("response", lambda r: failed_reqs.append(f"{r.status} {r.url}") if r.status >= 400 else None)
    page.goto(cfg["url"], wait_until="networkidle", timeout=30000)
    page.wait_for_timeout(int(cfg.get("wait_ms", 1000)))
    overflow_x = page.evaluate("() => document.documentElement.scrollWidth > window.innerWidth")
    title = page.title()
    page.screenshot(path=out_path, full_page=bool(cfg.get("full_page", False)))
    b.close()
print(json.dumps({
    "ok": True,
    "url": cfg["url"],
    "title": title,
    "viewport": vp,
    "screenshot": out_path,
    "horizontalOverflow": overflow_x,
    "consoleErrorCount": len(errors),
    "consoleErrors": errors[:10],
    "httpErrorCount": len(failed_reqs),
    "httpErrors": failed_reqs[:10]
}, ensure_ascii=False))
`;

async function webRead({ url, render_js = false, wait_ms = 1800 }) {
  if (!/^https?:\/\//i.test(String(url || ""))) throw new Error("URL must start with http:// or https://");
  if (!render_js) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36" },
        signal: AbortSignal.timeout(15000),
      });
      const ct = res.headers.get("content-type") || "";
      const raw = await res.text();
      if (ct.includes("json") || ct.includes("text/plain") || ct.includes("markdown")) {
        return JSON.stringify({ url, status: res.status, mode: "fetch", text: raw.slice(0, 14000) }, null, 2);
      }
      const clean = stripHtml(raw);
      if (clean.length >= 250) {
        const titleM = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
        return JSON.stringify({ url, status: res.status, mode: "fetch", title: stripHtml(titleM?.[1] || ""), text: clean.slice(0, 14000) }, null, 2);
      }
    } catch {
      // Fallback to headless Playwright below
    }
  }
  return runPlaywrightPython(PW_READ_PY, JSON.stringify({ url, wait_ms }));
}

function webScreenshot({ url, viewport = "desktop", full_page = false, out_path = "", wait_ms = 1000 }) {
  if (!/^https?:\/\//i.test(String(url || ""))) throw new Error("URL must start with http:// or https://");
  const target =
    out_path ||
    path.join(os.tmpdir(), "orbit-web-shots", `shot_${viewport}_${Date.now()}.png`);
  return runPlaywrightPython(PW_SHOT_PY, JSON.stringify({ url, viewport, full_page, out_path: target, wait_ms }));
}

const TOOLS = [
  {
    name: "web_search",
    description: "100% free live web search (DuckDuckGo, 0 API keys, 0 HTTP 402). Use this instead of built-in paid websearch.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
        limit: { type: "number", description: "Max results (default 6, max 12)" },
      },
      required: ["query"],
    },
  },
  {
    name: "web_read",
    description: "Fetch and extract clean text from any URL. Automatically falls back to headless Playwright Chromium for JS-rendered pages (or set render_js: true explicitly).",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Target HTTP/HTTPS URL" },
        render_js: { type: "boolean", description: "Force headless Playwright Chromium rendering (default false)" },
        wait_ms: { type: "number", description: "Wait time after load for JS hydration (default 1800)" },
      },
      required: ["url"],
    },
  },
  {
    name: "web_screenshot",
    description: "Audit any live URL (including localhost) via Headless Playwright Chromium: saves desktop (1440x900) or mobile (390x844) PNG and returns console errors, HTTP errors, and horizontal overflow checks.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Target URL (e.g. http://127.0.0.1:3000)" },
        viewport: { type: "string", enum: ["desktop", "mobile"], description: "desktop (1440x900) or mobile (390x844)" },
        full_page: { type: "boolean", description: "Capture full scrollable page (default false)" },
        out_path: { type: "string", description: "Optional absolute path for output PNG" },
        wait_ms: { type: "number", description: "Wait time after networkidle (default 1000)" },
      },
      required: ["url"],
    },
  },
];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

let queue = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  queue = queue.then(() => handleLine(line)).catch(() => {});
});

async function handleLine(line) {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = req;
  if (method === "notifications/initialized" || id === undefined) return;
  try {
    if (method === "initialize") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "orbit-web", version: "2.0.0" },
        },
      });
    } else if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    } else if (method === "tools/call") {
      const name = params?.name;
      const args = params?.arguments || {};
      let text;
      if (name === "web_search") {
        const res = await freeWebSearch(args.query, Math.min(Math.max(Number(args.limit) || 6, 1), 12));
        text = JSON.stringify({ query: args.query, count: res.length, results: res }, null, 2);
      } else if (name === "web_read") {
        text = await webRead(args);
      } else if (name === "web_screenshot") {
        text = webScreenshot(args);
      } else {
        throw new Error(`Unknown tool: ${name}`);
      }
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
    } else if (method === "ping") {
      send({ jsonrpc: "2.0", id, result: {} });
    } else {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (err) {
    send({ jsonrpc: "2.0", id, error: { code: -32000, message: String(err?.message || err) } });
  }
}
