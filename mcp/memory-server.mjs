#!/usr/bin/env node
/**
 * ORBIT Living Brain & Local Memory MCP Server (stdio JSON-RPC 2.0)
 * 100% LOCAL & OFFLINE — zero cloud quota:
 *  - Antigravity 590-chat SQLite FTS5 recall (ag_recall.py)
 *  - OpenCode own chat history search (opencode.db read-only via node:sqlite)
 *  - Persistent auto-learning User Profile (local-memory/user-profile.md)
 *  - Deduplicated technical lessons log (local-memory/lessons.jsonl)
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import readline from "node:readline";
import { execFileSync, spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

const HOME = os.homedir();
const MEMORY_DIR = process.env.ORBIT_MEMORY_DIR || path.join(HOME, ".config", "opencode", "local-memory");
const LESSONS_FILE = path.join(MEMORY_DIR, "lessons.jsonl");
const PROFILE_FILE = path.join(MEMORY_DIR, "user-profile.md");
const INBOX_FILE = path.join(MEMORY_DIR, "corrections-inbox.jsonl");
const OPENCODE_DB =
  process.env.ORBIT_OPENCODE_DB || path.join(HOME, ".local", "share", "opencode", "opencode.db");
const AG_RECALL_SCRIPT =
  process.env.ORBIT_AG_RECALL_SCRIPT ||
  path.join(HOME, ".gemini", "config", "skills", "antigravity-recall", "scripts", "ag_recall.py");
const PYTHON_BIN = process.env.ORBIT_PYTHON || "python";

const SECRET_RE =
  /(?:ghp_[A-Za-z0-9]{15,}|github_pat_[A-Za-z0-9_]{15,}|nvapi-[A-Za-z0-9_-]{15,}|AIza[0-9A-Za-z_-]{25,}|sk-[A-Za-z0-9]{18,}|sk_user_[A-Za-z0-9_-]{10,})/g;

const DEFAULT_PROFILE = `# User Profile & Learned Preferences (Local Only — Never Push to GitHub)

## Communication & Working Style
- Concise, direct, evidence-first responses.

## Learned Preferences & Corrections
`;

function redact(text) {
  return String(text || "").replace(SECRET_RE, "[REDACTED_SECRET]");
}

const INTERNAL_FENCE_RE =
  /<(?:orbit-living-brain|user-profile|recent-lessons|recent-opencode-sessions|prefetched-memory|top-used-skills|post-turn-review|auto-learn-trigger|workspace-state|antigravity-compaction-preserve|post-compaction-restore)\b[^>]*>[\s\S]*?<\/(?:orbit-living-brain|user-profile|recent-lessons|recent-opencode-sessions|prefetched-memory|top-used-skills|post-turn-review|auto-learn-trigger|workspace-state|antigravity-compaction-preserve|post-compaction-restore)>/gi;

function scrubInternalFences(text) {
  return redact(String(text || "").replace(INTERNAL_FENCE_RE, " "));
}

function ensureMemoryDir() {
  fs.mkdirSync(MEMORY_DIR, { recursive: true });
}

function ensureProfileFile() {
  ensureMemoryDir();
  if (!fs.existsSync(PROFILE_FILE)) {
    fs.writeFileSync(PROFILE_FILE, DEFAULT_PROFILE, "utf8");
  }
}

const AG_INDEX_DB =
  process.env.AG_INDEX || path.join(HOME, ".local", "share", "opencode", "antigravity-index", "index.db");
let lastBgRefreshMs = 0;

function maybeRefreshAgIndex() {
  try {
    if (!fs.existsSync(AG_RECALL_SCRIPT)) return;
    const now = Date.now();
    if (now - lastBgRefreshMs < 15 * 60 * 1000) return;
    const stale = !fs.existsSync(AG_INDEX_DB) || now - fs.statSync(AG_INDEX_DB).mtimeMs > 15 * 60 * 1000;
    if (!stale) return;
    lastBgRefreshMs = now;
    const child = spawn(PYTHON_BIN, ["-B", AG_RECALL_SCRIPT, "index"], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
  } catch {}
}

function runAgRecall(args) {
  if (!fs.existsSync(AG_RECALL_SCRIPT)) {
    return JSON.stringify({
      error: "ag_recall.py not found locally",
      hint: "Install antigravity-recall skill or set ORBIT_AG_RECALL_SCRIPT",
    });
  }
  maybeRefreshAgIndex();
  try {
    const out = execFileSync(PYTHON_BIN, ["-B", AG_RECALL_SCRIPT, ...args], {
      encoding: "utf8",
      timeout: 25000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    });
    return redact(out.trim()).slice(0, 12000);
  } catch (err) {
    return JSON.stringify({ error: redact(err?.stderr || err?.message || String(err)).slice(0, 600) });
  }
}

function loadLessons() {
  if (!fs.existsSync(LESSONS_FILE)) return [];
  return fs
    .readFileSync(LESSONS_FILE, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function normKey(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function saveLesson({ topic, mistake, verifiedFix, tags = [] }) {
  ensureMemoryDir();
  const cleanTopic = redact(topic).slice(0, 140);
  const cleanMistake = redact(mistake).slice(0, 400);
  const cleanFix = redact(verifiedFix).slice(0, 600);
  const all = loadLessons();
  const sig = `${normKey(cleanTopic)}::${normKey(cleanFix).slice(0, 80)}`;
  const existing = all.find((x) => `${normKey(x.topic)}::${normKey(x.verifiedFix).slice(0, 80)}` === sig);
  if (existing) {
    return { ...existing, deduplicated: true };
  }
  const entry = {
    id: `mem_${Date.now().toString(36)}`,
    ts: new Date().toISOString(),
    topic: cleanTopic,
    mistake: cleanMistake,
    verifiedFix: cleanFix,
    tags: Array.isArray(tags) ? tags.slice(0, 8).map((t) => String(t).slice(0, 32)) : [],
  };
  fs.appendFileSync(LESSONS_FILE, JSON.stringify(entry) + "\n", "utf8");
  return entry;
}

function searchLessons(query, limit = 8) {
  const q = String(query || "").toLowerCase().trim();
  const terms = q.split(/\s+/).filter(Boolean);
  const all = loadLessons();
  if (!terms.length) return all.slice(-limit).reverse();
  const scored = all
    .map((item) => {
      const hay = `${item.topic} ${item.mistake} ${item.verifiedFix} ${(item.tags || []).join(" ")}`.toLowerCase();
      let score = 0;
      for (const t of terms) if (hay.includes(t)) score += 1;
      return { item, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((x) => x.item);
}

function learnProfilePreference({ rule, category = "preference" }) {
  ensureProfileFile();
  const cleanRule = redact(String(rule || "").replace(/\s+/g, " ").trim()).slice(0, 260);
  if (!cleanRule) throw new Error("rule must be non-empty");
  const date = new Date().toISOString().slice(0, 10);
  const tag = category && category !== "preference" ? `[${redact(category).slice(0, 20)}] ` : "";
  const bullet = `- [${date}] ${tag}${cleanRule}`;

  let content = fs.readFileSync(PROFILE_FILE, "utf8");
  const marker = "## Learned Preferences & Corrections";
  if (!content.includes(marker)) {
    content = content.trimEnd() + `\n\n${marker}\n`;
  }
  const [head, tailRaw = ""] = content.split(marker);
  const lines = tailRaw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("- "));

  const newKey = normKey(cleanRule);
  const dup = lines.find((l) => {
    const body = normKey(l.replace(/^-\s*\[\d{4}-\d{2}-\d{2}\]\s*(?:\[[^\]]+\]\s*)?/, ""));
    return body === newKey || (body.length > 24 && (body.includes(newKey) || newKey.includes(body)));
  });
  if (dup) {
    return { ok: true, deduplicated: true, entry: dup, totalLearned: lines.length };
  }

  lines.push(bullet);
  const capped = lines.slice(-22); // Keep profile compact forever
  const updated = `${head.trimEnd()}\n\n${marker}\n${capped.join("\n")}\n`;
  fs.writeFileSync(PROFILE_FILE, updated, "utf8");
  return { ok: true, deduplicated: false, entry: bullet, totalLearned: capped.length };
}

function readProfileSummary() {
  ensureProfileFile();
  const profile = redact(fs.readFileSync(PROFILE_FILE, "utf8")).slice(0, 4000);
  const recentLessons = loadLessons().slice(-6).reverse();
  let inboxCount = 0;
  try {
    if (fs.existsSync(INBOX_FILE)) {
      inboxCount = fs.readFileSync(INBOX_FILE, "utf8").split(/\r?\n/).filter(Boolean).length;
    }
  } catch {}
  let opencodeSessions = 0;
  try {
    if (fs.existsSync(OPENCODE_DB)) {
      const db = new DatabaseSync(OPENCODE_DB, { readOnly: true });
      opencodeSessions = Number(db.prepare("SELECT COUNT(*) as c FROM session_v2 WHERE parent_id IS NULL").get()?.c || 0);
      db.close();
    }
  } catch {}
  let topUsedSkills = [];
  try {
    const usagePath = path.join(MEMORY_DIR, "skill-usage.json");
    if (fs.existsSync(usagePath)) {
      const raw = JSON.parse(fs.readFileSync(usagePath, "utf8")) || {};
      topUsedSkills = Object.entries(raw)
        .sort((a, b) => (b[1]?.use_count || 0) - (a[1]?.use_count || 0))
        .slice(0, 6)
        .map(([name, info]) => ({ name, use_count: info?.use_count || 0, last_used_at: info?.last_used_at || "" }));
    }
  } catch {}
  return { profile, recentLessons, topUsedSkills, pendingInboxSignals: inboxCount, opencodeSessions };
}

function searchOpenCodeHistory({ query = "", directory = "", limit = 8 }) {
  if (!fs.existsSync(OPENCODE_DB)) {
    return { error: `OpenCode DB not found at ${OPENCODE_DB}`, sessions: [] };
  }
  const lim = Math.min(Math.max(Number(limit) || 8, 1), 20);
  const q = String(query || "").trim();
  const dirFilter = String(directory || "").trim().replace(/\\/g, "/").toLowerCase();
  const db = new DatabaseSync(OPENCODE_DB, { readOnly: true });
  try {
    if (!q) {
      const rows = db
        .prepare(
          `SELECT id, title, directory, time_updated
           FROM session_v2
           WHERE parent_id IS NULL
           ORDER BY time_updated DESC
           LIMIT 40`
        )
        .all();
      const filtered = rows
        .filter((r) => !dirFilter || String(r.directory || "").replace(/\\/g, "/").toLowerCase().includes(dirFilter))
        .slice(0, lim)
        .map((r) => ({
          sessionId: r.id,
          title: redact(r.title || "(untitled)"),
          directory: r.directory || "",
          updatedAt: r.time_updated ? new Date(r.time_updated).toISOString() : "",
        }));
      return { mode: "recent", count: filtered.length, sessions: filtered };
    }

    const terms = q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 4);
    const primary = `%${terms[0]}%`;
    const partRows = db
      .prepare(
        `SELECT s.id, s.title, s.directory, s.time_updated, p.data, p.time_created, 'part' AS src
         FROM session_part p
         JOIN session_v2 s ON s.id = p.session_id
         WHERE s.parent_id IS NULL
           AND (lower(s.title) LIKE ? OR (p.type = 'text' AND lower(p.data) LIKE ?))
         ORDER BY p.time_created DESC
         LIMIT 200`
      )
      .all(primary, primary);

    const userRows = db
      .prepare(
        `SELECT s.id, s.title, s.directory, s.time_updated, m.data, m.time_created, 'user' AS src
         FROM session_message m
         JOIN session_v2 s ON s.id = m.session_id
         WHERE s.parent_id IS NULL
           AND m.type = 'user'
           AND (lower(s.title) LIKE ? OR lower(m.data) LIKE ?)
         ORDER BY m.time_created DESC
         LIMIT 150`
      )
      .all(primary, primary);

    const rows = [...userRows, ...partRows].sort((a, b) => (b.time_created || 0) - (a.time_created || 0));

    const bySession = new Map();
    for (const r of rows) {
      if (dirFilter && !String(r.directory || "").replace(/\\/g, "/").toLowerCase().includes(dirFilter)) continue;
      let txt = "";
      try {
        const j = JSON.parse(r.data);
        if (r.src === "user" && typeof j?.text === "string") txt = j.text;
        else if (j?.type === "text" && typeof j?.text === "string") txt = j.text;
      } catch {}
      const hay = `${r.title || ""} ${txt}`.toLowerCase();
      if (!terms.every((t) => hay.includes(t))) continue;

      if (!bySession.has(r.id)) {
        bySession.set(r.id, {
          sessionId: r.id,
          title: redact(r.title || "(untitled)"),
          directory: r.directory || "",
          updatedAt: r.time_updated ? new Date(r.time_updated).toISOString() : "",
          snippets: [],
        });
      }
      const entry = bySession.get(r.id);
      if (txt && entry.snippets.length < 3) {
        const cleanTxt = scrubInternalFences(txt);
        const idx = cleanTxt.toLowerCase().indexOf(terms[0]);
        const start = Math.max(0, (idx >= 0 ? idx : 0) - 80);
        const snip = cleanTxt.slice(start, start + 260).replace(/\s+/g, " ").trim();
        if (snip && !entry.snippets.includes(snip)) entry.snippets.push(snip);
      }
      if (bySession.size >= lim) break;
    }

    const sessions = Array.from(bySession.values());
    return { mode: "search", query: q, count: sessions.length, sessions };
  } finally {
    db.close();
  }
}

const TOOLS = [
  {
    name: "profile_read",
    description:
      "Read the user's living profile (communication style, domains, hard boundaries, learned preferences & corrections) plus latest technical lessons.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "profile_learn",
    description:
      "AUTOMATICALLY persist a newly observed user preference, habit, or correction into local-memory/user-profile.md (deduplicated, secret-redacted, auto-injected into every future chat). Call this automatically whenever the user corrects you or states how they like things done — do not wait for /learn.",
    inputSchema: {
      type: "object",
      properties: {
        rule: {
          type: "string",
          description: "Concise 1-sentence preference or correction (e.g. 'Always name new video folders with underscores and zero spaces')",
        },
        category: {
          type: "string",
          description: "Optional short category: preference | correction | workflow | style | boundary",
        },
      },
      required: ["rule"],
    },
  },
  {
    name: "opencode_history_search",
    description:
      "Search the user's OWN past OpenCode chat history directly from local opencode.db (100% offline, 0 tokens). Leave query empty to list most recent OpenCode sessions (optionally filtered by workspace directory).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords to search across OpenCode chat titles and messages (empty = list recent chats)" },
        directory: { type: "string", description: "Optional workspace path substring filter (e.g. 'MyWorkspace')" },
        limit: { type: "number", description: "Max sessions to return (default 8, max 20)" },
      },
    },
  },
  {
    name: "recall_search",
    description:
      "Search the user's local Antigravity chat corpus (590+ chats, SQLite FTS5, 100% offline, 0 Antigravity tokens) for prior work, fixes, or setups before rebuilding from scratch.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords to search in local Antigravity chat index" },
        limit: { type: "number", description: "Max results (default 5, max 15)" },
      },
      required: ["query"],
    },
  },
  {
    name: "recall_rules",
    description:
      "Fetch the user's recurring binding rules, constraints, and past corrections from the local Antigravity corpus (0 cloud tokens).",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Max rules to return (default 15)" },
      },
    },
  },
  {
    name: "recall_show",
    description: "Inspect concise turns of a specific local Antigravity conversation_id returned by recall_search.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "string", description: "Exact conversation_id UUID" },
        turns: { type: "number", description: "Max turns (default 8)" },
      },
      required: ["conversation_id"],
    },
  },
  {
    name: "memory_save",
    description:
      "Persist a newly verified technical bug fix or pitfall into local shared memory (~/.config/opencode/local-memory/lessons.jsonl). Auto-deduplicated & secret-redacted; latest lessons are auto-injected into future chats.",
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string", description: "Short topic name (e.g. 'opencode-v2.4-plugins')" },
        mistake: { type: "string", description: "What failed or pitfall hit" },
        verifiedFix: { type: "string", description: "Exact verified working fix or rule" },
        tags: { type: "array", items: { type: "string" }, description: "Optional short tags" },
      },
      required: ["topic", "verifiedFix"],
    },
  },
  {
    name: "memory_search",
    description: "Search locally persisted ORBIT technical lessons/fixes from previous sessions before debugging.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords (empty returns most recent lessons)" },
        limit: { type: "number", description: "Max entries (default 8)" },
      },
    },
  },
];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function handleCall(name, args = {}) {
  switch (name) {
    case "profile_read":
      return JSON.stringify(readProfileSummary(), null, 2);
    case "profile_learn":
      return JSON.stringify(learnProfilePreference({ rule: args.rule, category: args.category || "preference" }), null, 2);
    case "opencode_history_search":
      return JSON.stringify(
        searchOpenCodeHistory({ query: args.query || "", directory: args.directory || "", limit: args.limit || 8 }),
        null,
        2
      );
    case "recall_search": {
      const n = String(Math.min(Math.max(Number(args.limit) || 5, 1), 15));
      return runAgRecall(["search", String(args.query || ""), "-n", n]);
    }
    case "recall_rules": {
      const n = String(Math.min(Math.max(Number(args.limit) || 15, 1), 30));
      return runAgRecall(["rules", "-n", n]);
    }
    case "recall_show": {
      const turns = String(Math.min(Math.max(Number(args.turns) || 8, 1), 16));
      return runAgRecall(["show", String(args.conversation_id || ""), "--turns", turns]);
    }
    case "memory_save": {
      const saved = saveLesson({
        topic: args.topic,
        mistake: args.mistake || "",
        verifiedFix: args.verifiedFix,
        tags: args.tags || [],
      });
      return JSON.stringify({ ok: true, saved }, null, 2);
    }
    case "memory_search": {
      const hits = searchLessons(args.query || "", Math.min(Math.max(Number(args.limit) || 8, 1), 20));
      return JSON.stringify({ count: hits.length, lessons: hits }, null, 2);
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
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
          serverInfo: { name: "orbit-memory", version: "2.3.0" },
        },
      });
    } else if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    } else if (method === "tools/call") {
      const text = handleCall(params?.name, params?.arguments || {});
      send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text }] },
      });
    } else if (method === "ping") {
      send({ jsonrpc: "2.0", id, result: {} });
    } else {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (err) {
    send({ jsonrpc: "2.0", id, error: { code: -32000, message: redact(err?.message || String(err)) } });
  }
});
