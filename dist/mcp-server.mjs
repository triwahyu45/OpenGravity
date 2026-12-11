#!/usr/bin/env node
// OpenGravity Native Antigravity MCP Server (zero-dependency Node.js ESM)
// Supports BOTH Content-Length framed JSON-RPC 2.0 and NDJSON framing over stdio.
// Compound tools: opencode_dispatch, opencode_steer, opencode_teach, opencode_control, opencode_sync_standalone.

import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, "..");

const SERVER_NAME = "opengravity";
const SERVER_VERSION = (() => {
  try {
    return String(JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "plugin.json"), "utf8")).version || "0.2.0");
  } catch {
    return "0.2.0";
  }
})();

const PYTHON_BIN = process.env.OPENGRAVITY_PYTHON || process.env.ORBIT_PYTHON || "python";

const SECRET_PATTERNS = [
  /nvapi-[A-Za-z0-9_-]{16,}/g,
  /ghp_[A-Za-z0-9]{15,}/g,
  /gho_[A-Za-z0-9]{15,}/g,
  /github_pat_[A-Za-z0-9_]{15,}/g,
  /sk-(?:proj|ant|live)?-?[A-Za-z0-9_-]{16,}/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /(Bearer\s+)[A-Za-z0-9._-]{20,}/gi,
  /((?:api[_-]?key|token|secret|password)\s*[=:]\s*['"]?)[A-Za-z0-9._-]{16,}/gi,
];

function redactSecrets(text) {
  let out = String(text || "");
  for (const pat of SECRET_PATTERNS) {
    out = out.replace(pat, (m, g1) => (g1 ? `${g1}[REDACTED_SECRET]` : "[REDACTED_SECRET]"));
  }
  return out;
}

function getPaths() {
  const home = os.homedir();
  const opencodeDir = process.env.OPENGRAVITY_OPENCODE_DIR || path.join(home, ".config", "opencode");
  const memDir = process.env.ORBIT_MEMORY_DIR || path.join(opencodeDir, "local-memory");
  const ogHome = process.env.OPENGRAVITY_HOME || path.join(home, ".opengravity");
  const bridgePath =
    process.env.OPENGRAVITY_BRIDGE_PATH ||
    path.join(PLUGIN_ROOT, "bridge", "opengravity_bridge.py");
  const port = Number(process.env.ORBIT_OPENCODE_PORT || 28894);
  return { home, opencodeDir, memDir, ogHome, bridgePath, port };
}

function sha256File(filePath) {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  } catch {
    return null;
  }
}

function probePort(host, port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

function runBridgeAsync(bridgeArgs, timeoutMs = 960000) {
  const { bridgePath, memDir } = getPaths();
  if (!fs.existsSync(bridgePath)) {
    return Promise.resolve({
      ok: false,
      error: `Bridge script not found at ${bridgePath}`,
    });
  }
  return new Promise((resolve) => {
    const env = {
      ...process.env,
      PYTHONIOENCODING: "utf-8",
      ORBIT_MEMORY_DIR: memDir,
    };
    const child = spawn(PYTHON_BIN, ["-B", bridgePath, ...bridgeArgs], {
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGTERM"); } catch {}
    }, timeoutMs);
    timer.unref();

    child.stdout.on("data", (chunk) => {
      if (stdout.length < 2_000_000) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 500_000) stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, error: `Failed to spawn ${PYTHON_BIN}: ${err.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        resolve({ ok: false, error: `Bridge timed out after ${Math.round(timeoutMs / 1000)}s`, stderr: redactSecrets(stderr.slice(-1000)) });
        return;
      }
      const trimmed = stdout.trim();
      let parsed = null;
      if (trimmed) {
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          const lastBrace = trimmed.lastIndexOf("{");
          if (lastBrace >= 0) {
            try { parsed = JSON.parse(trimmed.slice(lastBrace)); } catch {}
          }
        }
      }
      if (code === 0 && parsed !== null) {
        resolve({ ok: true, data: parsed });
      } else if (code === 0) {
        resolve({ ok: true, data: { raw: redactSecrets(trimmed.slice(0, 6000)) } });
      } else {
        resolve({
          ok: false,
          exit_code: code,
          error: redactSecrets((stderr || trimmed || `Exit code ${code}`).slice(0, 2000)),
          data: parsed,
        });
      }
    });
  });
}

function getGitDiffStat(workspace) {
  try {
    if (!workspace || !fs.existsSync(path.join(workspace, ".git"))) return null;
    const r = spawnSync("git", ["status", "--short"], {
      cwd: workspace,
      encoding: "utf8",
      timeout: 4000,
      windowsHide: true,
    });
    const d = spawnSync("git", ["diff", "--stat"], {
      cwd: workspace,
      encoding: "utf8",
      timeout: 4000,
      windowsHide: true,
    });
    return {
      status_short: (r.stdout || "").trim().slice(0, 900),
      diff_stat: (d.stdout || "").trim().slice(0, 900),
    };
  } catch {
    return null;
  }
}

function clampText(text, maxChars) {
  const s = String(text || "");
  if (s.length <= maxChars) return s;
  const omitted = s.length - maxChars;
  return `${s.slice(0, maxChars)}\n... [trimmed ${omitted} chars for lean permanent chat]`;
}

function composeDispatchBrief(args = {}) {
  const parts = [String(args.brief || "").trim()];
  if (Array.isArray(args.files_hint) && args.files_hint.length > 0) {
    const cleanFiles = args.files_hint.map((f) => String(f || "").trim()).filter(Boolean).slice(0, 20);
    if (cleanFiles.length > 0) {
      parts.push(`TARGET FILES:\n- ${cleanFiles.join("\n- ")}`);
    }
  }
  if (args.constraints && String(args.constraints).trim()) {
    parts.push(`CONSTRAINTS & INVARIANTS:\n${String(args.constraints).trim()}`);
  }
  if (args.pass_criteria && String(args.pass_criteria).trim()) {
    parts.push(`PASS CRITERIA (MUST VERIFY BEFORE FINISHING):\n${String(args.pass_criteria).trim()}`);
  }
  return parts.filter(Boolean).join("\n\n");
}

function compactBridgePayload(payload, maxReplyChars = 1800) {
  if (!payload || typeof payload !== "object") return payload;
  const limit = Math.max(400, Math.min(8000, Number(maxReplyChars) || 1800));
  const out = { ...payload };
  if (out.reply && typeof out.reply === "object") {
    const rep = { ...out.reply };
    if (typeof rep.last_reply === "string") {
      rep.last_reply = clampText(rep.last_reply, limit);
    }
    if (Array.isArray(rep.new_errors)) {
      const totalErrs = rep.new_errors.length;
      rep.new_errors = rep.new_errors.slice(0, 6).map((e) =>
        e && typeof e === "object"
          ? { ...e, err: clampText(e.err || "", 200) }
          : clampText(e, 200)
      );
      if (totalErrs > 6) rep.new_errors_truncated = totalErrs - 6;
    }
    if (Array.isArray(rep.changed_files) && rep.changed_files.length > 25) {
      rep.changed_files_total = rep.changed_files.length;
      rep.changed_files = rep.changed_files.slice(0, 25);
    }
    out.reply = rep;
  }
  if (out.git && typeof out.git === "object") {
    out.git = {
      status_short: clampText(out.git.status_short || "", 900),
      diff_stat: clampText(out.git.diff_stat || "", 900),
    };
  }
  return out;
}

function promoteRuleToAgentsMd(opencodeDir, topic, verifiedFix) {
  const agentsPath = path.join(opencodeDir, "AGENTS.md");
  const cleanTopic = redactSecrets(String(topic || "").replace(/\s+/g, " ").trim()).slice(0, 90);
  const cleanFix = redactSecrets(String(verifiedFix || "").replace(/\s+/g, " ").trim()).slice(0, 360);
  if (!cleanTopic || !cleanFix) return { promoted: false, reason: "empty" };

  fs.mkdirSync(opencodeDir, { recursive: true });
  let content = fs.existsSync(agentsPath) ? fs.readFileSync(agentsPath, "utf8") : "# OpenGravity Agent Rules\n";
  const header = "## Teacher-Distilled Permanent Rules";
  const bullet = `- **[${cleanTopic}]** ${cleanFix}`;
  if (content.toLowerCase().includes(`[${cleanTopic.toLowerCase()}]`) || content.includes(cleanFix.slice(0, 80))) {
    return { promoted: false, duplicate: true, path: agentsPath };
  }
  if (!content.includes(header)) {
    content = `${content.trimEnd()}\n\n${header}\n${bullet}\n`;
  } else {
    content = `${content.trimEnd()}\n${bullet}\n`;
  }
  fs.writeFileSync(agentsPath, content, "utf8");
  return { promoted: true, duplicate: false, path: agentsPath };
}

function readLessons(memDir, query = "", limit = 10) {
  const lessonsPath = path.join(memDir, "lessons.jsonl");
  if (!fs.existsSync(lessonsPath)) return { total: 0, teacher_count: 0, items: [] };
  const all = [];
  for (const ln of fs.readFileSync(lessonsPath, "utf8").split(/\r?\n/)) {
    if (!ln.trim()) continue;
    try {
      const obj = JSON.parse(ln);
      if (obj && typeof obj === "object") all.push(obj);
    } catch {}
  }
  const q = String(query || "").trim().toLowerCase();
  const isTeacher = (x) =>
    /antigravity|supervisor/i.test(String(x.source || "")) ||
    (Array.isArray(x.tags) && x.tags.includes("teacher-distilled"));

  const teacherCount = all.filter(isTeacher).length;
  let filtered = all.slice().reverse();
  if (q) {
    const terms = q.split(/\s+/).filter((t) => t.length >= 2);
    filtered = filtered
      .map((x) => {
        const hay = `${x.topic || ""} ${x.mistake || ""} ${x.verifiedFix || ""} ${x.workspace || ""} ${(x.tags || []).join(" ")}`.toLowerCase();
        let score = 0;
        for (const t of terms) if (hay.includes(t)) score += 1;
        if (score > 0 && isTeacher(x)) score += 2;
        return { x, score };
      })
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((r) => r.x);
  }
  const capped = Math.max(1, Math.min(30, Number(limit) || 10));
  return {
    total: all.length,
    teacher_count: teacherCount,
    items: filtered.slice(0, capped).map((x) => ({
      id: x.id,
      ts: x.ts,
      topic: x.topic,
      source: x.source || "user",
      workspace: x.workspace || "",
      tags: x.tags || [],
      mistake: redactSecrets(String(x.mistake || "")).slice(0, 180),
      verifiedFix: redactSecrets(String(x.verifiedFix || "")).slice(0, 260),
    })),
  };
}

function syncStandaloneOpencode(args = {}) {
  const { opencodeDir, memDir, ogHome, port } = getPaths();
  const report = {
    ok: true,
    opencode_dir: opencodeDir,
    og_home: ogHome,
    actions: {},
  };

  // 1. Sync bridge script
  const srcBridge = path.join(PLUGIN_ROOT, "bridge", "opengravity_bridge.py");
  const dstBridge = path.join(ogHome, "bridge", "opengravity_bridge.py");
  if (fs.existsSync(srcBridge)) {
    fs.mkdirSync(path.dirname(dstBridge), { recursive: true });
    const same = sha256File(srcBridge) === sha256File(dstBridge);
    if (!same) fs.copyFileSync(srcBridge, dstBridge);
    report.actions.bridge = same ? "up_to_date" : "synced";
  }

  // 2. Sync harness plugin cleanly (never create duplicate plugin alongside antigravity-engine.ts)
  const pluginsDir = path.join(opencodeDir, "plugins");
  fs.mkdirSync(pluginsDir, { recursive: true });
  const srcHarness = path.join(PLUGIN_ROOT, "plugins", "opengravity-harness.ts");
  const ogHarness = path.join(pluginsDir, "opengravity-harness.ts");
  const legacyHarness = path.join(pluginsDir, "antigravity-engine.ts");
  const updateLegacy = Boolean(args.update_legacy_plugin);

  if (fs.existsSync(srcHarness)) {
    if (fs.existsSync(legacyHarness) && !fs.existsSync(ogHarness)) {
      if (updateLegacy) {
        const bak = `${legacyHarness}.bak`;
        fs.copyFileSync(legacyHarness, bak);
        const adapted = fs
          .readFileSync(srcHarness, "utf8")
          .replace('id: "opengravity-harness"', 'id: "antigravity-engine"');
        fs.writeFileSync(legacyHarness, adapted, "utf8");
        report.actions.harness = "updated_legacy(antigravity-engine.ts, backup saved)";
      } else {
        report.actions.harness = "kept_existing(antigravity-engine.ts; pass update_legacy_plugin=true to overwrite)";
      }
    } else {
      const same = sha256File(srcHarness) === sha256File(ogHarness);
      if (!same) {
        if (fs.existsSync(ogHarness)) fs.copyFileSync(ogHarness, `${ogHarness}.bak`);
        fs.copyFileSync(srcHarness, ogHarness);
      }
      report.actions.harness = same ? "up_to_date(opengravity-harness.ts)" : "synced(opengravity-harness.ts)";
    }
  }

  // 3. Sync slash commands (additive only)
  const srcCmds = path.join(PLUGIN_ROOT, "commands");
  const dstCmds = path.join(opencodeDir, "commands");
  if (fs.existsSync(srcCmds)) {
    fs.mkdirSync(dstCmds, { recursive: true });
    let syncedCmds = 0;
    for (const fn of fs.readdirSync(srcCmds)) {
      if (!fn.endsWith(".md")) continue;
      const s = path.join(srcCmds, fn);
      const d = path.join(dstCmds, fn);
      if (!fs.existsSync(d) || args.force_commands) {
        fs.copyFileSync(s, d);
        syncedCmds += 1;
      }
    }
    report.actions.commands = `synced_${syncedCmds}_files`;
  }

  // 4. Optional preset copy (NEVER overwrites existing opencode.json unless explicitly requested)
  const presetName = String(args.preset || "").trim();
  const presetMap = {
    "nvidia-free": "nvidia-nim-3lane.json",
    "ollama-4gb": "ollama-local-4gb.json",
    "ollama-8gb": "ollama-local-8gb.json",
    custom: "openai-compatible.json",
  };
  if (presetName && presetMap[presetName]) {
    const srcPreset = path.join(PLUGIN_ROOT, "presets", presetMap[presetName]);
    const dstCfg = path.join(opencodeDir, "opencode.json");
    if (!fs.existsSync(dstCfg) || args.overwrite_preset === true) {
      if (fs.existsSync(dstCfg)) fs.copyFileSync(dstCfg, `${dstCfg}.bak`);
      fs.copyFileSync(srcPreset, dstCfg);
      report.actions.preset = `installed(${presetMap[presetName]})`;
    } else {
      report.actions.preset = "skipped_existing_opencode_json(preserves API keys; pass overwrite_preset=true to replace)";
    }
  }

  // 5. Ensure AGENTS.md exists
  const dstAgents = path.join(opencodeDir, "AGENTS.md");
  const srcAgents = path.join(PLUGIN_ROOT, "prompts", "AGENTS.md");
  if (!fs.existsSync(dstAgents) && fs.existsSync(srcAgents)) {
    fs.copyFileSync(srcAgents, dstAgents);
    report.actions.agents_md = "installed";
  } else {
    report.actions.agents_md = fs.existsSync(dstAgents) ? "present" : "missing";
  }

  // 6. Living Brain summary
  const lessons = readLessons(memDir, "", 3);
  report.living_brain = {
    memory_dir: memDir,
    total_lessons: lessons.total,
    teacher_distilled: lessons.teacher_count,
  };
  report.port = port;
  return report;
}

const TOOL_DEFS = [
  {
    name: "opencode_dispatch",
    description:
      "Compound tool: launch or reuse a permanent OpenCode V2 session in workspace, auto-compact if long, send structured brief (with pass_criteria/constraints/files_hint), reactively wait for completion, and return lean trimmed reply + errors + git diff summary (0 polling turns).",
    inputSchema: {
      type: "object",
      properties: {
        workspace: { type: "string", description: "Absolute path to the target project workspace." },
        title: { type: "string", description: "Permanent session title matching the current task/chat." },
        brief: { type: "string", description: "Core task scope and objective." },
        pass_criteria: { type: "string", description: "Exact verifiable pass criteria or test command(s) that must exit 0." },
        constraints: { type: "string", description: "Hard constraints, edge-case invariants, or forbidden edits (e.g. keep public API, do not edit smoke tests)." },
        files_hint: { type: "array", items: { type: "string" }, description: "Optional list of target files/modules to prioritize." },
        agent: { type: "string", description: "OpenCode agent ID (default: build)." },
        model: { type: "string", description: "Optional provider/model#variant override." },
        out_dir: { type: "string", description: "Optional handoff subfolder (omitted when no_handoff=true)." },
        no_handoff: { type: "boolean", description: "Send brief directly without writing handoff file (default: true)." },
        new_session: { type: "boolean", description: "Force creating a brand-new session instead of reusing title." },
        wait: { type: "boolean", description: "Wait reactively until OpenCode finishes (default: true)." },
        timeout: { type: "integer", description: "Max wait seconds (default: 600)." },
        include_git_diff: { type: "boolean", description: "Append compact git status/diff --stat summary (default: true)." },
        max_reply_chars: { type: "integer", description: "Max characters to keep in reply.last_reply for lean permanent chats (default: 1800, range: 400..8000)." },
      },
      required: ["workspace", "title", "brief"],
    },
  },
  {
    name: "opencode_steer",
    description:
      "Compound tool: send fast-path surgical Antigravity audit corrections into an OpenCode session (skips redundant @auditor re-review by default), wait for fix completion, return lean output, and automatically distill verified lessons into lessons.jsonl on clean root success.",
    inputSchema: {
      type: "object",
      properties: {
        workspace: { type: "string", description: "Absolute path to the project workspace." },
        session: { type: "string", description: "Target OpenCode session ID (ses_...)." },
        message: { type: "string", description: "Concise audit correction (prefer 'Salah: ... Harusnya: ...' or 'Mistake: ... Fix: ...')." },
        teach_topic: { type: "string", description: "Optional kebab-case topic slug for the auto-captured teacher lesson." },
        no_teach: { type: "boolean", description: "Set true to skip auto-capturing into lessons.jsonl." },
        surgical: { type: "boolean", description: "Fast-path surgical fix mode (default: true): apply targeted edit + run verification tests to exit 0 without full @auditor re-review." },
        full_audit: { type: "boolean", description: "Set true to force full @auditor re-review after steering (overrides surgical; default: false)." },
        delivery: { type: "string", enum: ["steer", "queue"], description: "Delivery mode (default: steer)." },
        wait: { type: "boolean", description: "Wait reactively for OpenCode's revision reply (default: true)." },
        timeout: { type: "integer", description: "Max wait seconds (default: 360)." },
        max_reply_chars: { type: "integer", description: "Max characters to keep in reply.last_reply for lean permanent chats (default: 1800, range: 400..8000)." },
      },
      required: ["workspace", "session", "message"],
    },
  },
  {
    name: "opencode_teach",
    description:
      "Save a secret-redacted, deduplicated Antigravity-verified lesson directly into OpenCode's Living Brain (0 OpenCode turns), optionally promoting permanent universal rules into OpenCode's AGENTS.md so standalone Only-OpenCode sessions inherit them automatically.",
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string", description: "Short kebab-case topic slug." },
        fix: { type: "string", description: "Exact verified rule, fix, or architectural invariant." },
        mistake: { type: "string", description: "What failed or must be avoided." },
        tags: { type: "string", description: "Comma-separated tags (e.g. wal,concurrency,python)." },
        workspace: { type: "string", description: "Optional workspace path (only basename slug is stored)." },
        source: { type: "string", description: "Source tag (default: antigravity-supervisor)." },
        promote_to_agents_md: { type: "boolean", description: "Also append as a deduplicated permanent rule in OpenCode AGENTS.md." },
      },
      required: ["topic", "fix"],
    },
  },
  {
    name: "opencode_control",
    description:
      "Unified OpenCode V2 session, daemon, and Living Brain manager: status, projects, compare, tail, compact, model, rename, command, stop, delete, or lessons.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "projects", "compare", "tail", "compact", "model", "rename", "command", "stop", "delete", "lessons"],
          description: "Control action to execute.",
        },
        workspace: { type: "string", description: "Required for status and compare." },
        session: { type: "string", description: "Required for tail, compact, model, rename, command, stop, delete; optional for status." },
        model: { type: "string", description: "Required for action=model (e.g. nvidia-2/nvidia/nemotron-3.5-super-vl-120b-a12b#none)." },
        title: { type: "string", description: "Required for action=rename." },
        name: { type: "string", description: "Required for action=command (e.g. goal, review, init)." },
        text: { type: "string", description: "Optional arguments for action=command." },
        n: { type: "integer", description: "Message count for action=tail or limit for action=lessons (default: 8)." },
        query: { type: "string", description: "Optional keyword filter for action=lessons." },
      },
      required: ["action"],
    },
  },
  {
    name: "opencode_sync_standalone",
    description:
      "Sync and verify standalone OpenCode installation (Superpowers harness plugin, bridge script, slash commands, AGENTS.md, optional preset without clobbering API keys, daemon probe, and Living Brain health).",
    inputSchema: {
      type: "object",
      properties: {
        preset: {
          type: "string",
          enum: ["nvidia-free", "ollama-4gb", "ollama-8gb", "custom"],
          description: "Optional OpenCode config preset to install if opencode.json is missing.",
        },
        overwrite_preset: { type: "boolean", description: "Replace existing opencode.json (creates .bak first; default: false to preserve API keys)." },
        update_legacy_plugin: { type: "boolean", description: "If antigravity-engine.ts is installed, update it cleanly with backup (default: false)." },
        force_commands: { type: "boolean", description: "Overwrite existing slash command markdown files (default: false)." },
      },
    },
  },
];

async function handleToolCall(name, args = {}) {
  const { opencodeDir, memDir, port } = getPaths();

  if (name === "opencode_dispatch") {
    if (!args.workspace || !args.title || !args.brief) {
      return { isError: true, text: "workspace, title, and brief are required." };
    }
    const fullBrief = composeDispatchBrief(args);
    const cliArgs = ["launch", "--workspace", String(args.workspace), "--title", String(args.title), "--brief", fullBrief];
    if (args.agent) cliArgs.push("--agent", String(args.agent));
    if (args.model) cliArgs.push("--model", String(args.model));
    if (args.no_handoff !== false) {
      cliArgs.push("--no-handoff");
    } else if (args.out_dir) {
      cliArgs.push("--out-dir", String(args.out_dir));
    }
    if (args.new_session) cliArgs.push("--new");
    const doWait = args.wait !== false;
    const timeoutS = Math.max(30, Math.min(1200, Number(args.timeout) || 600));
    if (doWait) cliArgs.push("--wait", "--timeout", String(timeoutS));

    const res = await runBridgeAsync(cliArgs, (timeoutS + 30) * 1000);
    if (!res.ok) return { isError: true, text: JSON.stringify(res, null, 2) };
    const payload = res.data || {};
    if (args.include_git_diff !== false) {
      const diff = getGitDiffStat(String(args.workspace));
      if (diff) payload.git = diff;
    }
    const lean = compactBridgePayload(payload, args.max_reply_chars);
    return { isError: false, text: redactSecrets(JSON.stringify(lean, null, 2)) };
  }

  if (name === "opencode_steer") {
    if (!args.workspace || !args.session || !args.message) {
      return { isError: true, text: "workspace, session, and message are required." };
    }
    const cliArgs = [
      "steer",
      "--workspace", String(args.workspace),
      "--session", String(args.session),
      "--message", String(args.message),
      "--delivery", args.delivery === "queue" ? "queue" : "steer",
    ];
    if (args.full_audit === true || args.surgical === false) {
      cliArgs.push("--full-audit");
    } else {
      cliArgs.push("--surgical");
    }
    if (args.teach_topic) cliArgs.push("--teach-topic", String(args.teach_topic));
    if (args.no_teach) cliArgs.push("--no-teach");
    const doWait = args.wait !== false;
    const timeoutS = Math.max(30, Math.min(900, Number(args.timeout) || 360));
    if (doWait) cliArgs.push("--wait", "--timeout", String(timeoutS));

    const res = await runBridgeAsync(cliArgs, (timeoutS + 30) * 1000);
    if (!res.ok) return { isError: true, text: JSON.stringify(res, null, 2) };
    const lean = compactBridgePayload(res.data || {}, args.max_reply_chars);
    return { isError: false, text: redactSecrets(JSON.stringify(lean, null, 2)) };
  }

  if (name === "opencode_teach") {
    if (!args.topic || !args.fix) {
      return { isError: true, text: "topic and fix are required." };
    }
    const cliArgs = ["teach", "--topic", String(args.topic), "--fix", String(args.fix)];
    if (args.mistake) cliArgs.push("--mistake", String(args.mistake));
    if (args.tags) cliArgs.push("--tags", String(args.tags));
    if (args.workspace) cliArgs.push("--workspace", String(args.workspace));
    if (args.source) cliArgs.push("--source", String(args.source));

    const res = await runBridgeAsync(cliArgs, 30000);
    if (!res.ok) return { isError: true, text: JSON.stringify(res, null, 2) };
    const out = res.data || {};
    if (args.promote_to_agents_md) {
      out.agents_md_promotion = promoteRuleToAgentsMd(opencodeDir, args.topic, args.fix);
    }
    return { isError: false, text: redactSecrets(JSON.stringify(out, null, 2)) };
  }

  if (name === "opencode_control") {
    const action = String(args.action || "").trim();
    if (action === "lessons") {
      const data = readLessons(memDir, args.query || "", args.n || 10);
      return { isError: false, text: JSON.stringify({ ok: true, action: "lessons", ...data }, null, 2) };
    }
    let cliArgs = null;
    if (action === "projects") {
      cliArgs = ["projects"];
    } else if (action === "status") {
      if (!args.workspace) return { isError: true, text: "workspace is required for action=status." };
      cliArgs = ["status", "--workspace", String(args.workspace)];
      if (args.session) cliArgs.push("--session", String(args.session));
    } else if (action === "compare") {
      if (!args.workspace) return { isError: true, text: "workspace is required for action=compare." };
      cliArgs = ["compare", "--workspace", String(args.workspace)];
    } else if (action === "tail") {
      if (!args.session) return { isError: true, text: "session is required for action=tail." };
      cliArgs = ["tail", "--session", String(args.session), "-n", String(Math.max(1, Math.min(40, Number(args.n) || 8)))];
    } else if (action === "compact" || action === "stop" || action === "delete") {
      if (!args.session) return { isError: true, text: `session is required for action=${action}.` };
      cliArgs = [action, "--session", String(args.session)];
    } else if (action === "model") {
      if (!args.session || !args.model) return { isError: true, text: "session and model are required for action=model." };
      cliArgs = ["model", "--session", String(args.session), "--model", String(args.model)];
    } else if (action === "rename") {
      if (!args.session || !args.title) return { isError: true, text: "session and title are required for action=rename." };
      cliArgs = ["rename", "--session", String(args.session), "--title", String(args.title)];
    } else if (action === "command") {
      if (!args.session || !args.name) return { isError: true, text: "session and name are required for action=command." };
      cliArgs = ["command", "--session", String(args.session), "--name", String(args.name)];
      if (args.text) cliArgs.push("--text", String(args.text));
    } else {
      return { isError: true, text: `Unsupported action: ${action}` };
    }
    const res = await runBridgeAsync(cliArgs, 60000);
    if (!res.ok) return { isError: true, text: JSON.stringify(res, null, 2) };
    return { isError: false, text: redactSecrets(JSON.stringify(res.data, null, 2)) };
  }

  if (name === "opencode_sync_standalone") {
    const report = syncStandaloneOpencode(args);
    report.daemon_online = await probePort("127.0.0.1", port, 400);
    return { isError: false, text: JSON.stringify(report, null, 2) };
  }

  return { isError: true, text: `Unknown tool: ${name}` };
}

function writeFramed(payload, useContentLength) {
  const json = JSON.stringify(payload);
  if (useContentLength) {
    const bytes = Buffer.byteLength(json, "utf8");
    process.stdout.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

async function handleJsonRpc(msg, useContentLength) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;
  const hasId = id !== undefined && id !== null;

  if (method === "notifications/initialized" || method === "initialized") {
    return;
  }
  if (method === "ping") {
    if (hasId) writeFramed({ jsonrpc: "2.0", id, result: {} }, useContentLength);
    return;
  }
  if (method === "initialize") {
    const clientVer = params?.protocolVersion || "2024-11-05";
    if (hasId) {
      writeFramed(
        {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: clientVer,
            capabilities: { tools: {} },
            serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          },
        },
        useContentLength
      );
    }
    return;
  }
  if (method === "tools/list") {
    if (hasId) {
      writeFramed({ jsonrpc: "2.0", id, result: { tools: TOOL_DEFS } }, useContentLength);
    }
    return;
  }
  if (method === "tools/call") {
    const toolName = String(params?.name || "");
    const toolArgs = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
    try {
      const res = await handleToolCall(toolName, toolArgs);
      if (hasId) {
        writeFramed(
          {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: res.text }],
              ...(res.isError ? { isError: true } : {}),
            },
          },
          useContentLength
        );
      }
    } catch (err) {
      if (hasId) {
        writeFramed(
          {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: redactSecrets(err instanceof Error ? err.message : String(err)) }],
              isError: true,
            },
          },
          useContentLength
        );
      }
    }
    return;
  }

  if (hasId) {
    writeFramed(
      {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      },
      useContentLength
    );
  }
}

function startStdioServer() {
  let buf = Buffer.alloc(0);
  let inFlight = 0;
  let stdinEnded = false;
  let exiting = false;
  let dispatchChain = Promise.resolve();

  const maybeExit = () => {
    if (!stdinEnded || inFlight !== 0 || exiting) return;
    exiting = true;
    const failsafe = setTimeout(() => process.exit(0), 150);
    failsafe.unref();
    try {
      process.stdout.end(() => process.exit(0));
    } catch {
      process.exit(0);
    }
  };

  const dispatchText = (jsonText, useContentLength) => {
    let parsed;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      writeFramed({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, useContentLength);
      return;
    }
    inFlight += 1;
    dispatchChain = dispatchChain
      .then(() => handleJsonRpc(parsed, useContentLength))
      .catch(() => {})
      .finally(() => {
        inFlight -= 1;
        maybeExit();
      });
  };

  const drainBuffer = () => {
    while (buf.length > 0) {
      let start = 0;
      while (start < buf.length && (buf[start] === 0x20 || buf[start] === 0x09 || buf[start] === 0x0d || buf[start] === 0x0a)) {
        start += 1;
      }
      if (start > 0) buf = buf.subarray(start);
      if (buf.length === 0) break;

      const headPreview = buf.subarray(0, Math.min(buf.length, 32)).toString("ascii");
      if (/^Content-Length:/i.test(headPreview)) {
        const crlf2 = buf.indexOf("\r\n\r\n");
        const lf2 = buf.indexOf("\n\n");
        const cr2lf = buf.indexOf("\r\r\n\r\r\n");
        let sepIdx = -1;
        let sepLen = 0;
        if (crlf2 >= 0) { sepIdx = crlf2; sepLen = 4; }
        else if (cr2lf >= 0) { sepIdx = cr2lf; sepLen = 6; }
        else if (lf2 >= 0) { sepIdx = lf2; sepLen = 2; }
        if (sepIdx < 0) break;
        const headerStr = buf.subarray(0, sepIdx).toString("ascii");
        const m = headerStr.match(/Content-Length:\s*(\d+)/i);
        if (!m) {
          buf = buf.subarray(sepIdx + sepLen);
          continue;
        }
        const contentLen = Number(m[1]);
        const bodyStart = sepIdx + sepLen;
        if (buf.length < bodyStart + contentLen) break;
        const bodyStr = buf.subarray(bodyStart, bodyStart + contentLen).toString("utf8");
        buf = buf.subarray(bodyStart + contentLen);
        dispatchText(bodyStr, true);
        continue;
      }

      const nlIdx = buf.indexOf(0x0a);
      if (nlIdx < 0) {
        if (stdinEnded) {
          const rem = buf.toString("utf8").trim();
          buf = Buffer.alloc(0);
          if (rem) dispatchText(rem, false);
        }
        break;
      }
      const line = buf.subarray(0, nlIdx).toString("utf8").trim();
      buf = buf.subarray(nlIdx + 1);
      if (line) dispatchText(line, false);
    }
  };

  process.stdin.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    drainBuffer();
  });
  process.stdin.on("end", () => {
    stdinEnded = true;
    drainBuffer();
    maybeExit();
  });
  process.stdout.on("error", (err) => {
    if (err && (err.code === "EPIPE" || err.code === "EOF" || err.code === "ECONNRESET")) {
      process.exit(0);
    }
  });
}

if (process.argv.includes("--version")) {
  process.stdout.write(`${SERVER_NAME} ${SERVER_VERSION}\n`);
  process.exit(0);
} else {
  startStdioServer();
}
