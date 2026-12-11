#!/usr/bin/env node
// OpenGravity Antigravity SessionStart Hook (zero-dependency Node.js ESM)
// - Checks OpenCode daemon health (127.0.0.1:28894, 250ms timeout)
// - Auto-syncs OpenGravity bridge & standalone harness (without creating duplicate plugins or touching API keys)
// - Reports Living Brain teacher-distilled lesson counts into Antigravity systemMessage

import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, "..");

function sha256File(filePath) {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  } catch {
    return null;
  }
}

function syncFileIfChanged(src, dst) {
  if (!fs.existsSync(src)) return "missing_src";
  const srcHash = sha256File(src);
  const dstHash = sha256File(dst);
  if (srcHash && srcHash === dstHash) return "up_to_date";
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  return dstHash ? "updated" : "installed";
}

function probePort(host, port, timeoutMs = 250) {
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

function readLessonStats(memDir) {
  const lessonsPath = path.join(memDir, "lessons.jsonl");
  if (!fs.existsSync(lessonsPath)) return { total: 0, teacher: 0 };
  let total = 0;
  let teacher = 0;
  try {
    const lines = fs.readFileSync(lessonsPath, "utf8").split(/\r?\n/);
    for (const ln of lines) {
      if (!ln.trim()) continue;
      try {
        const obj = JSON.parse(ln);
        total += 1;
        if (
          /antigravity|supervisor/i.test(String(obj.source || "")) ||
          (Array.isArray(obj.tags) && obj.tags.includes("teacher-distilled"))
        ) {
          teacher += 1;
        }
      } catch {}
    }
  } catch {}
  return { total, teacher };
}

function readPluginVersion() {
  try {
    const pj = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "plugin.json"), "utf8"));
    return String(pj.version || "0.2.0");
  } catch {
    return "0.2.0";
  }
}

async function main() {
  try {
    const home = os.homedir();
    const opencodeDir = process.env.OPENGRAVITY_OPENCODE_DIR || path.join(home, ".config", "opencode");
    const memDir = process.env.ORBIT_MEMORY_DIR || path.join(opencodeDir, "local-memory");
    const ogHome = process.env.OPENGRAVITY_HOME || path.join(home, ".opengravity");
    const port = Number(process.env.ORBIT_OPENCODE_PORT || 28894);

    // 1. Auto-sync bridge script to ~/.opengravity/bridge/opengravity_bridge.py
    const bridgeSync = syncFileIfChanged(
      path.join(PLUGIN_ROOT, "bridge", "opengravity_bridge.py"),
      path.join(ogHome, "bridge", "opengravity_bridge.py")
    );

    // 2. Non-destructive standalone harness auto-sync (avoid duplicate plugin if antigravity-engine.ts is active)
    let harnessStatus = "skipped_no_opencode_dir";
    if (fs.existsSync(opencodeDir)) {
      const pluginsDir = path.join(opencodeDir, "plugins");
      const ogHarness = path.join(pluginsDir, "opengravity-harness.ts");
      const legacyHarness = path.join(pluginsDir, "antigravity-engine.ts");
      const srcHarness = path.join(PLUGIN_ROOT, "plugins", "opengravity-harness.ts");
      if (fs.existsSync(ogHarness) || !fs.existsSync(legacyHarness)) {
        harnessStatus = syncFileIfChanged(srcHarness, ogHarness);
      } else {
        harnessStatus = "custom_plugin_present(antigravity-engine.ts)";
      }
    }

    const [daemonOnline, lessons] = await Promise.all([
      probePort("127.0.0.1", port, 250),
      Promise.resolve(readLessonStats(memDir)),
    ]);

    const ver = readPluginVersion();
    const msg = [
      `[OpenGravity v${ver}] Native OpenCode V2 bridge ready.`,
      `- OpenCode daemon (127.0.0.1:${port}): ${daemonOnline ? "ONLINE" : "OFFLINE (auto-starts on opencode_dispatch)"}`,
      `- Standalone sync: bridge=${bridgeSync}, harness=${harnessStatus}`,
      `- Living Brain: ${lessons.total} lessons (${lessons.teacher} teacher-distilled from Antigravity)`,
      `- Compound MCP tools: opencode_dispatch, opencode_steer, opencode_teach, opencode_control, opencode_sync_standalone`,
    ].join("\n");

    const response = {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: msg,
          },
        },
      ],
    };
    process.stdout.write(`${JSON.stringify(response)}\n`);
  } catch {
    process.stdout.write("{}\n");
  }
}

void main();
