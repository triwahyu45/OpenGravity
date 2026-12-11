#!/usr/bin/env python3
"""Offline self-test & security hygiene suite for OpenGravity."""

from __future__ import annotations

import importlib.util
import json
import os
import py_compile
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

SECRET_PATTERNS = [
    re.compile(r"nvapi-[A-Za-z0-9_-]{20,}"),
    re.compile(r"gh[po]_[A-Za-z0-9]{20,}"),
    re.compile(r"github_pat_[A-Za-z0-9_]{20,}"),
    re.compile(r"sk-(?:proj|ant|live)-[A-Za-z0-9_-]{12,}"),
    re.compile(r"AIza[0-9A-Za-z_-]{20,}"),
    re.compile(r"AKIA[0-9A-Z]{16}"),
    re.compile(
        r"(?:[A-Z]:\\{1,2}Users\\{1,2}|/Users/|/home/)"
        r"(?![<$%\{]|(?:your|user|username|example|demo|runner|vscode)\b)"
        r"[A-Za-z0-9._-]{2,}(?:[/\\]|$)",
        re.I,
    ),
    re.compile(
        r"\b[D-Z]:\\{1,2}(?!My[ _]Projects\b|proj\b|work\b|demo\b)[A-Za-z0-9_ .-]{3,}\\{1,2}",
        re.I,
    ),
    re.compile(r"\(\d{8,12}\)"),
]


class TestOpenGravity(unittest.TestCase):
    def test_presets_valid_and_bounded(self):
        preset_files = sorted((ROOT / "presets").glob("*.json"))
        self.assertEqual(len(preset_files), 4, "Expected 4 presets")
        for pf in preset_files:
            data = json.loads(pf.read_text(encoding="utf-8"))
            self.assertIn("agent", data)
            self.assertIn("build", data["agent"])
            self.assertIsInstance(data["agent"]["build"].get("steps"), int)
            self.assertLessEqual(data["agent"]["build"]["steps"], 40)
            self.assertGreater(data["agent"]["build"]["steps"], 0)
            if "auditor" in data["agent"]:
                self.assertLessEqual(data["agent"]["auditor"].get("steps", 99), 18)
                self.assertFalse(data["agent"]["auditor"]["tools"].get("write", True))
                self.assertFalse(data["agent"]["auditor"]["tools"].get("edit", True))

    def test_nvidia_preset_anti_truncation(self):
        data = json.loads((ROOT / "presets" / "nvidia-nim-3lane.json").read_text(encoding="utf-8"))
        for pk in ("nvidia", "nvidia-2", "nvidia-3"):
            prov = data["provider"][pk]
            self.assertNotIn("reasoningEffort", prov.get("options", {}))
            svl = prov["models"]["nvidia/nemotron-3.5-super-vl-120b-a12b"]
            self.assertGreaterEqual(svl["limit"]["output"], 32768)
        for ak in ("build", "general", "explore", "auditor"):
            self.assertEqual(data["agent"][ak].get("variant"), "none")

    def test_python_scripts_compile(self):
        for pyf in [
            ROOT / "bridge" / "opengravity_bridge.py",
            ROOT / "scripts" / "bench_harness.py",
        ]:
            self.assertTrue(pyf.is_file(), f"Missing {pyf}")
            py_compile.compile(str(pyf), doraise=True)

    def test_harness_plugin_superpowers_present(self):
        ts = (ROOT / "plugins" / "opengravity-harness.ts").read_text(encoding="utf-8")
        for token in [
            "detectUnixOnWindows",
            "isVerificationCommand",
            "checkTwoStrikeLoop",
            "detectPrematureStop",
            "OpenGravity Auto-Continuation Guard",
            "selectRelevantLessons",
            "teacher-verified-lessons",
            "opengravity-verify-gate",
            "Read-Before-Edit Guard",
            "Image-Hygiene Anti-Loop Guard",
            'id: "opengravity-harness"',
        ]:
            self.assertIn(token, ts, f"Missing {token} in opengravity-harness.ts")
        self.assertNotIn(
            "/^\\[(?:AUTO-STEERING|ORBIT Auto-Failover)/i",
            ts,
            "Supervisor AUTO-STEERING must NOT be discarded by recordCorrectionInbox",
        )

    def test_harness_logic_via_node(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not installed")
        js_test = r"""
const UNIX_RE = [
  /(?:^|[;&|]\s*)ls\s+-[a-zA-Z]*l[a-zA-Z]*/i,
  /(?:^|[;&|]\s*)which\s+\S+/i,
  /(?:^|[;&|]\s*)head\s+-n\s*\d+/i,
  /(?:^|[;&|]\s*)tail\s+-n\s*\d+/i,
];
const VERIFY_RE = /\b(?:pytest|unittest|py_compile|vitest|jest|npm\s+test|tsc\b|cargo\s+test|go\s+test|eval_skills\.py|bash\s+-n)\b/i;
if (!UNIX_RE.some(r => r.test("ls -la D:\\proj"))) process.exit(1);
if (!UNIX_RE.some(r => r.test("which python"))) process.exit(2);
if (UNIX_RE.some(r => r.test("Get-ChildItem -Force"))) process.exit(3);
if (!VERIFY_RE.test("python -m pytest tests/")) process.exit(4);
if (VERIFY_RE.test("echo hello")) process.exit(5);
console.log("NODE_LOGIC_OK");
"""
        p = subprocess.run([node, "-e", js_test], capture_output=True, text=True, timeout=15)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("NODE_LOGIC_OK", p.stdout)

    def test_zero_secrets_and_personal_paths(self):
        self_file = Path(__file__).resolve()
        hits = []
        for p in ROOT.rglob("*"):
            if not p.is_file() or ".git" in p.parts or "__pycache__" in p.parts:
                continue
            if p.resolve() == self_file:
                continue
            if p.suffix.lower() not in {".md", ".py", ".ts", ".js", ".mjs", ".json", ".ps1", ".sh", ".yml", ".yaml"}:
                continue
            txt = p.read_text(encoding="utf-8", errors="replace")
            for rx in SECRET_PATTERNS:
                if rx.search(txt):
                    hits.append(f"{p.relative_to(ROOT)} matched {rx.pattern}")
        self.assertEqual(hits, [], f"Security/privacy hits found: {hits}")

    def test_installers_syntax(self):
        ps = shutil.which("pwsh") or shutil.which("powershell")
        if ps:
            cmd = (
                "$errs=$null; "
                "[System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path 'install.ps1'),[ref]$null,[ref]$errs)|Out-Null; "
                "if($errs){$errs|ForEach-Object{Write-Error $_.Message};exit 1}"
            )
            r = subprocess.run([ps, "-NoProfile", "-Command", cmd], cwd=ROOT, capture_output=True, text=True, timeout=20)
            self.assertEqual(r.returncode, 0, r.stderr)
        bash = shutil.which("bash")
        if bash:
            r = subprocess.run([bash, "-n", "install.sh"], cwd=ROOT, capture_output=True, text=True, timeout=15)
            self.assertEqual(r.returncode, 0, r.stderr)

    def test_required_repo_files_exist(self):
        for rel in [
            "README.md",
            "LICENSE",
            ".gitignore",
            "install.ps1",
            "install.sh",
            ".github/workflows/ci.yml",
            "prompts/AGENTS.md",
            "plugins/opengravity-harness.ts",
            "bridge/opengravity_bridge.py",
            "rules/antigravity/opengravity-delegation.md",
            "mcp/memory-server.mjs",
            "mcp/web-server.mjs",
        ]:
            self.assertTrue((ROOT / rel).is_file(), f"Missing required file: {rel}")

    def test_teacher_distillation_teach_redact_dedup(self):
        bridge_py = ROOT / "bridge" / "opengravity_bridge.py"
        fake_secret = "nvapi-" + ("A1b2C3d4E5" * 4)
        with tempfile.TemporaryDirectory() as td:
            env = dict(os.environ)
            env["ORBIT_MEMORY_DIR"] = td
            cmd = [
                "python", "-B", str(bridge_py), "teach",
                "--workspace", "/tmp/demo_robot_project",
                "--topic", "mecanum-proportional-scaling",
                "--mistake", "Clipped wheel speeds independently",
                "--fix", f"Always scale wheel vector proportionally and never leak {fake_secret}",
                "--tags", "robotics,kinematics",
            ]
            r1 = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=20)
            self.assertEqual(r1.returncode, 0, r1.stderr)
            out1 = json.loads(r1.stdout)
            self.assertTrue(out1["saved"])
            self.assertFalse(out1["duplicate"])
            entry = out1["entry"]
            self.assertEqual(entry["source"], "antigravity-supervisor")
            self.assertEqual(entry["workspace"], "demo_robot_project")
            self.assertIn("[REDACTED_SECRET]", entry["verifiedFix"])
            self.assertNotIn(fake_secret, entry["verifiedFix"])
            self.assertIn("teacher-distilled", entry["tags"])

            # Second identical call must deduplicate
            r2 = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=20)
            self.assertEqual(r2.returncode, 0, r2.stderr)
            out2 = json.loads(r2.stdout)
            self.assertFalse(out2["saved"])
            self.assertTrue(out2["duplicate"])

            lines = [l for l in (Path(td) / "lessons.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
            self.assertEqual(len(lines), 1)

    def test_steer_autocapture_extractor(self):
        spec = importlib.util.spec_from_file_location("og_bridge", ROOT / "bridge" / "opengravity_bridge.py")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        # Short non-correction chatter -> ignored
        self.assertIsNone(mod.extract_steer_lesson("lanjut", workspace="/tmp/proj"))
        self.assertIsNone(mod.extract_steer_lesson("looks good thanks!", workspace="/tmp/proj"))

        # Substantive correction with Salah:/Harusnya: split -> captured
        cand = mod.extract_steer_lesson(
            "Salah: parser pakai <H little-endian. Harusnya: gunakan >H big-endian untuk CRC16.",
            workspace="/tmp/Telemetry_Core",
        )
        self.assertIsNotNone(cand)
        self.assertEqual(cand["topic"], "telemetry_core-supervisor-audit")
        self.assertIn("little-endian", cand["mistake"])
        self.assertIn("big-endian", cand["verified_fix"])

    def test_steer_autocapture_ignores_transient_subagent_errors(self):
        bridge_py = ROOT / "bridge" / "opengravity_bridge.py"
        with tempfile.TemporaryDirectory() as td:
            mem_dir = Path(td) / "mem"
            ws_dir = Path(td) / "ws"
            ws_dir.mkdir(parents=True, exist_ok=True)
            runner_code = f'''
import argparse, io, json, sys
from unittest import mock

sys.path.insert(0, {str(bridge_py.parent)!r})
import opengravity_bridge as ob

fake_reply = {{
    "state": "succeeded",
    "elapsed_s": 12,
    "last_reply": "Fixed DAG and DLQ exclusion.",
    "new_errors": [
        {{"session_id": "ses_sub_1", "is_subagent": True, "seq": 5, "tool": "read", "err": "transient subagent error"}}
    ],
}}

args = argparse.Namespace(
    workspace={str(ws_dir)!r},
    session="ses_root_demo",
    message="Salah: dispatch_ready mengizinkan dead_letter. Harusnya: kecualikan _dead_letter sebelum enqueue.",
    message_file=None,
    agent=None,
    compact_threshold=80,
    no_auto_compact=True,
    delivery="steer",
    out_dir=None,
    no_handoff=True,
    wait=True,
    timeout=30,
    no_teach=False,
    teach_topic="dlq-dispatch-exclusion",
)

buf = io.StringIO()
with mock.patch.object(ob, "ORBIT_MEMORY_DIR", {str(mem_dir)!r}), \\
     mock.patch.object(ob, "LESSONS_PATH", {str(mem_dir / "lessons.jsonl")!r}), \\
     mock.patch.object(ob, "find_opencode_cli", return_value="opencode"), \\
     mock.patch.object(ob, "ensure_service", return_value={{"service_running": True}}), \\
     mock.patch.object(ob, "ensure_valid_session_agent", return_value="build"), \\
     mock.patch.object(ob, "api_call", return_value=(True, {{}})), \\
     mock.patch.object(ob, "wait_for_session_reply", return_value=fake_reply), \\
     mock.patch("sys.stdout", buf):
    ob.cmd_steer(args)

out = json.loads(buf.getvalue())
assert out["ok"] is True
assert "teacher_lesson" in out, f"Expected teacher_lesson despite subagent error, got: {{out}}"
assert out["teacher_lesson"]["saved"] is True
assert out["teacher_lesson"]["entry"]["topic"] == "dlq-dispatch-exclusion"
print("SUBAGENT_TRANSIENT_AUTOCAPTURE_OK")
'''
            env = dict(os.environ)
            env["PYTHONIOENCODING"] = "utf-8"
            p = subprocess.run(["python", "-B", "-c", runner_code], env=env, capture_output=True, text=True, timeout=20)
            self.assertEqual(p.returncode, 0, p.stderr)
            self.assertIn("SUBAGENT_TRANSIENT_AUTOCAPTURE_OK", p.stdout)

    def test_context_aware_teacher_ranking_via_node(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not installed")
        js_rank = r"""
const path = require("node:path");
const STOP = new Set(["yang","untuk","dengan","this","that","from","make","check"]);
function selectRelevant(rawLessons, workspaceDir, userText, maxTeacher = 5, maxGeneral = 6) {
  const seen = new Set();
  const deduped = [];
  for (let i = rawLessons.length - 1; i >= 0; i--) {
    const x = rawLessons[i];
    const k = `${x.topic || ""}::${String(x.verifiedFix || "").slice(0, 60)}`.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    deduped.push({ x, recency: i });
  }
  const wsSlug = path.basename(workspaceDir || "").replace(/[^a-zA-Z0-9_-]+/g, "-").toLowerCase();
  const wsTokens = wsSlug.split(/[-_]+/).filter(w => w.length >= 3 && !STOP.has(w));
  const promptTokens = String(userText || "").toLowerCase().replace(/[^a-z0-9_-]+/g, " ").split(/\s+/).filter(w => w.length >= 3 && !STOP.has(w));
  const terms = Array.from(new Set([...wsTokens, ...promptTokens]));
  const scored = deduped.map(({ x, recency }) => {
    const isTeacher = /antigravity|supervisor/i.test(String(x.source || "")) || (Array.isArray(x.tags) && x.tags.includes("teacher-distilled"));
    const lessonWs = String(x.workspace || "").toLowerCase();
    const tagsArr = Array.isArray(x.tags) ? x.tags.map(t => String(t).toLowerCase()) : [];
    const headerHay = `${x.topic || ""} ${lessonWs} ${tagsArr.join(" ")}`.toLowerCase();
    const bodyHay = `${x.mistake || ""} ${x.verifiedFix || ""}`.toLowerCase();
    let score = 0;
    if (wsSlug && (lessonWs === wsSlug || tagsArr.includes(wsSlug) || headerHay.includes(wsSlug))) score += 6;
    for (const t of terms) {
      if (headerHay.includes(t)) score += 2;
      else if (bodyHay.includes(t)) score += 1;
    }
    if (isTeacher && score > 0) score += 3;
    return { x, recency, score, isTeacher };
  });
  const teacher = scored.filter(i => i.isTeacher).sort((a,b) => b.score - a.score || b.recency - a.recency).slice(0, maxTeacher).map(i => i.x);
  return { teacher };
}
const lessons = [
  { topic: "old-teacher-cad", workspace: "robot_arm", verifiedFix: "Use 0.25mm FDM clearance", source: "antigravity-supervisor", tags: ["cad","robot_arm"] },
];
for (let i = 0; i < 15; i++) {
  lessons.push({ topic: `unrelated-${i}`, workspace: "other_app", verifiedFix: `Unrelated log ${i}`, source: "user", tags: ["misc"] });
}
const res = selectRelevant(lessons, "/work/robot_arm", "Fix gear clearance in CAD");
if (!res.teacher.length || res.teacher[0].topic !== "old-teacher-cad") process.exit(1);
console.log("TEACHER_RANKING_OK");
"""
        p = subprocess.run([node, "-e", js_rank], capture_output=True, text=True, timeout=15)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("TEACHER_RANKING_OK", p.stdout)

    def test_auto_continuation_premature_stop_via_node(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not installed")
        js_cont = r"""
const WAITING_RE = /\b(?:background-result|menunggu hasil|waiting for (?:subagent|@auditor|@architect|background))\b/i;
const PROMISE_RE = /\b(?:saya akan (?:lanjut|lanjutkan|perbaiki|tulis ulang|edit|cek|verifikasi|memperbaiki|melanjutkan)|akan saya (?:lanjut|lanjutkan|perbaiki|tulis)|mari saya (?:lanjut|perbaiki|edit|tulis)|saya (?:perbaiki|tulis ulang) [a-z0-9_./-]+\.(?:py|ts|js|go|rs|cpp|c|h)|let me (?:now |continue |fix |rewrite |update )|i will now (?:fix|continue|update|rewrite)|i['’]ll (?:now )?(?:continue|fix|rewrite|update)|next,?\s+i(?:'ll| will)\s+(?:fix|update|edit|run))\b/i;
function detectPrematureStop(text, pendingFiles) {
  const tail = String(text || "").trim().slice(-650);
  if (WAITING_RE.test(tail)) return null;
  const hasPromise = PROMISE_RE.test(tail);
  if (pendingFiles.length > 0) return { reason: "unverified_edits" };
  if (hasPromise) return { reason: "premature_promise" };
  return null;
}
if (detectPrematureStop("Saya akan lanjutkan memperbaiki ledger.py dan cache.py.", [])?.reason !== "premature_promise") process.exit(1);
if (detectPrematureStop("Selesai edit wal.py.", ["src/wal.py"])?.reason !== "unverified_edits") process.exit(2);
if (detectPrematureStop("Tunggu background-result dari @auditor.", ["src/wal.py"]) !== null) process.exit(3);
if (detectPrematureStop("Semua 16/16 tes lulus, exit code 0. @auditor: PASS.", []) !== null) process.exit(4);
console.log("AUTO_CONTINUATION_OK");
"""
        p = subprocess.run([node, "-e", js_cont], capture_output=True, text=True, timeout=15)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("AUTO_CONTINUATION_OK", p.stdout)



    def test_v4_edge_case_invariants_configured(self):
        nim = json.loads((ROOT / "presets" / "nvidia-nim-3lane.json").read_text(encoding="utf-8"))
        arch_prompt = nim["agent"]["architect"]["prompt"]
        build_prompt = nim["agent"]["build"]["prompt"]
        for req in ["is_finite", "monotonic", "idempotency", "AST"]:
            self.assertIn(req.lower(), arch_prompt.lower(), f"Missing {req} in architect prompt")
            self.assertIn(req.lower(), build_prompt.lower(), f"Missing {req} in build prompt")
        ts = (ROOT / "plugins" / "opengravity-harness.ts").read_text(encoding="utf-8")
        self.assertIn("opengravity-edge-case-invariants", ts)
        self.assertIn("blocks.push(EDGE_CASE_INVARIANT_NOTICE)", ts)
        self.assertIn("refreshedBlocks.push(EDGE_CASE_INVARIANT_NOTICE)", ts)

    def test_antigravity_plugin_manifest_and_structure(self):
        for rel in [
            "plugin.json",
            "hooks.json",
            "mcp_config.json",
            "assets/logo.svg",
            "dist/mcp-server.mjs",
            "dist/session-start.mjs",
            "rules/AGENTS.md",
            "skills/opengravity-orchestrator/SKILL.md",
            "agents/opencode_auditor.md",
        ]:
            self.assertTrue((ROOT / rel).is_file(), f"Missing Antigravity plugin file: {rel}")

        pj = json.loads((ROOT / "plugin.json").read_text(encoding="utf-8"))
        self.assertEqual(pj["name"], "opengravity")
        self.assertTrue((ROOT / pj["logo"]).is_file())

        hj = json.loads((ROOT / "hooks.json").read_text(encoding="utf-8"))
        self.assertIn("opengravity-session-start", hj)
        self.assertIn("SessionStart", hj["opengravity-session-start"])

        mc = json.loads((ROOT / "mcp_config.json").read_text(encoding="utf-8"))
        srv = mc["mcpServers"]["opengravity"]
        self.assertEqual(srv["command"], "node")
        self.assertIn("${PLUGIN_ROOT}/dist/mcp-server.mjs", srv["args"])
        expected_tools = {
            "opencode_dispatch",
            "opencode_steer",
            "opencode_teach",
            "opencode_control",
            "opencode_sync_standalone",
        }
        self.assertEqual(set(srv["tools"].keys()), expected_tools)
        for tname in expected_tools:
            self.assertTrue(srv["tools"][tname].get("eager"), f"{tname} should be eager")

    def test_session_start_hook_isolated(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not installed")
        with tempfile.TemporaryDirectory() as td:
            oc_dir = Path(td) / "opencode"
            oc_dir.mkdir(parents=True, exist_ok=True)
            og_home = Path(td) / "opengravity"
            env = dict(os.environ)
            env["OPENGRAVITY_OPENCODE_DIR"] = str(oc_dir)
            env["ORBIT_MEMORY_DIR"] = str(oc_dir / "local-memory")
            env["OPENGRAVITY_HOME"] = str(og_home)
            env["ORBIT_OPENCODE_PORT"] = "59991"

            p = subprocess.run(
                [node, str(ROOT / "dist" / "session-start.mjs")],
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(p.returncode, 0, p.stderr)
            out = json.loads(p.stdout)
            msg = out["injectSteps"][0]["systemMessage"]["systemMessage"]
            self.assertIn("OpenGravity", msg)
            self.assertIn("opencode_dispatch", msg)
            self.assertTrue((og_home / "bridge" / "opengravity_bridge.py").is_file())
            self.assertTrue((oc_dir / "plugins" / "opengravity-harness.ts").is_file())

    def test_mcp_server_ndjson_and_content_length_compound_tools(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not installed")
        fake_secret = "nvapi-" + ("Z9y8X7w6V5" * 4)

        with tempfile.TemporaryDirectory() as td:
            oc_dir = Path(td) / "opencode"
            og_home = Path(td) / "opengravity"
            env = dict(os.environ)
            env["OPENGRAVITY_OPENCODE_DIR"] = str(oc_dir)
            env["ORBIT_MEMORY_DIR"] = str(oc_dir / "local-memory")
            env["OPENGRAVITY_HOME"] = str(og_home)
            env["ORBIT_OPENCODE_PORT"] = "59992"

            # 1. NDJSON batch test: initialize -> tools/list -> opencode_teach (with secret + promote) -> opencode_control(lessons) -> opencode_sync_standalone
            ndjson_reqs = [
                {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2024-11-05"}},
                {"jsonrpc": "2.0", "method": "notifications/initialized"},
                {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
                {
                    "jsonrpc": "2.0",
                    "id": 3,
                    "method": "tools/call",
                    "params": {
                        "name": "opencode_teach",
                        "arguments": {
                            "topic": "mcp-secret-redaction-check",
                            "mistake": "Leaked key in rule",
                            "fix": f"Always use env var placeholders instead of {fake_secret}",
                            "tags": "security,mcp",
                            "workspace": "/tmp/demo_mcp_ws",
                            "promote_to_agents_md": True,
                        },
                    },
                },
                {
                    "jsonrpc": "2.0",
                    "id": 4,
                    "method": "tools/call",
                    "params": {
                        "name": "opencode_control",
                        "arguments": {"action": "lessons", "query": "placeholders", "n": 5},
                    },
                },
                {
                    "jsonrpc": "2.0",
                    "id": 5,
                    "method": "tools/call",
                    "params": {
                        "name": "opencode_sync_standalone",
                        "arguments": {"preset": "ollama-4gb"},
                    },
                },
                {
                    "jsonrpc": "2.0",
                    "id": 6,
                    "method": "tools/call",
                    "params": {
                        "name": "opencode_sync_standalone",
                        "arguments": {"preset": "nvidia-free"},
                    },
                },
            ]
            stdin_ndjson = "\n".join(json.dumps(r) for r in ndjson_reqs) + "\n"
            p1 = subprocess.run(
                [node, str(ROOT / "dist" / "mcp-server.mjs")],
                input=stdin_ndjson,
                env=env,
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual(p1.returncode, 0, p1.stderr)
            resps = {obj["id"]: obj for obj in (json.loads(l) for l in p1.stdout.splitlines() if l.strip())}
            self.assertEqual(resps[1]["result"]["serverInfo"]["name"], "opengravity")

            tool_map = {t["name"]: t for t in resps[2]["result"]["tools"]}
            self.assertEqual(
                set(tool_map.keys()),
                {"opencode_dispatch", "opencode_steer", "opencode_teach", "opencode_control", "opencode_sync_standalone"},
            )
            dispatch_props = set(tool_map["opencode_dispatch"]["inputSchema"]["properties"].keys())
            self.assertTrue({"pass_criteria", "constraints", "files_hint", "max_reply_chars"}.issubset(dispatch_props))
            steer_props = set(tool_map["opencode_steer"]["inputSchema"]["properties"].keys())
            self.assertTrue({"surgical", "full_audit", "max_reply_chars"}.issubset(steer_props))

            teach_out = json.loads(resps[3]["result"]["content"][0]["text"])
            self.assertTrue(teach_out["saved"])
            self.assertTrue(teach_out["agents_md_promotion"]["promoted"])
            self.assertNotIn(fake_secret, resps[3]["result"]["content"][0]["text"])
            agents_txt = (oc_dir / "AGENTS.md").read_text(encoding="utf-8")
            self.assertIn("[mcp-secret-redaction-check]", agents_txt)
            self.assertIn("[REDACTED_SECRET]", agents_txt)
            self.assertNotIn(fake_secret, agents_txt)

            lessons_out = json.loads(resps[4]["result"]["content"][0]["text"])
            self.assertEqual(lessons_out["total"], 1)
            self.assertEqual(lessons_out["teacher_count"], 1)
            self.assertEqual(lessons_out["items"][0]["topic"], "mcp-secret-redaction-check")

            sync1 = json.loads(resps[5]["result"]["content"][0]["text"])
            self.assertTrue(sync1["ok"])
            self.assertIn("installed(ollama-local-4gb.json)", sync1["actions"]["preset"])
            self.assertTrue((oc_dir / "plugins" / "opengravity-harness.ts").is_file())
            self.assertTrue((oc_dir / "opencode.json").is_file())
            self.assertTrue((oc_dir / "commands" / "audit.md").is_file())

            # Second sync without overwrite_preset must preserve existing opencode.json
            sync2 = json.loads(resps[6]["result"]["content"][0]["text"])
            self.assertIn("skipped_existing_opencode_json", sync2["actions"]["preset"])

            # 2. Content-Length framing test (used by strict LSP/MCP clients)
            cl_req = json.dumps({"jsonrpc": "2.0", "id": 99, "method": "ping"})
            cl_payload = f"Content-Length: {len(cl_req.encode('utf-8'))}\r\n\r\n{cl_req}".encode("utf-8")
            p2 = subprocess.run(
                [node, str(ROOT / "dist" / "mcp-server.mjs")],
                input=cl_payload,
                env=env,
                capture_output=True,
                timeout=15,
            )
            self.assertEqual(p2.returncode, 0, p2.stderr.decode("utf-8", errors="replace"))
            out2 = p2.stdout.decode("utf-8", errors="replace")
            self.assertIn("Content-Length:", out2)
            body = out2.split("\r\n\r\n", 1)[1]
            self.assertEqual(json.loads(body)["id"], 99)

    def test_v021_structured_dispatch_compact_output_and_surgical_steer(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not installed")
        with tempfile.TemporaryDirectory() as td:
            tdp = Path(td)
            ws_dir = tdp / "ws"
            ws_dir.mkdir(parents=True, exist_ok=True)
            stub_bridge = tdp / "stub_bridge.py"
            stub_bridge.write_text(
                '''import json, sys
args = sys.argv[1:]
cmd = args[0] if args else ""
out = {
    "ok": True,
    "action": cmd,
    "received_args": args,
    "reply": {
        "state": "succeeded",
        "elapsed_s": 5.0,
        "last_reply": "A" * 5000,
        "new_errors": [{"seq": i, "err": "E" * 400} for i in range(10)],
        "changed_files": [f"file_{i}.py" for i in range(35)],
    },
}
print(json.dumps(out))
''',
                encoding="utf-8",
            )
            env = dict(os.environ)
            env["PYTHONIOENCODING"] = "utf-8"
            env["OPENGRAVITY_BRIDGE_PATH"] = str(stub_bridge)
            reqs = [
                {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2024-11-05"}},
                {"jsonrpc": "2.0", "method": "notifications/initialized"},
                {
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": {
                        "name": "opencode_dispatch",
                        "arguments": {
                            "workspace": str(ws_dir),
                            "title": "Permanent Chat",
                            "brief": "Fix rate limiter",
                            "files_hint": ["src/rate_limiter.py"],
                            "constraints": "Keep public API intact",
                            "pass_criteria": "python -m unittest exits 0",
                            "max_reply_chars": 500,
                            "include_git_diff": False,
                        },
                    },
                },
                {
                    "jsonrpc": "2.0",
                    "id": 3,
                    "method": "tools/call",
                    "params": {
                        "name": "opencode_steer",
                        "arguments": {
                            "workspace": str(ws_dir),
                            "session": "ses_demo",
                            "message": "Salah: x. Harusnya: y.",
                            "max_reply_chars": 450,
                        },
                    },
                },
                {
                    "jsonrpc": "2.0",
                    "id": 4,
                    "method": "tools/call",
                    "params": {
                        "name": "opencode_steer",
                        "arguments": {
                            "workspace": str(ws_dir),
                            "session": "ses_demo",
                            "message": "Full audit check",
                            "full_audit": True,
                        },
                    },
                },
            ]
            p = subprocess.run(
                [node, str(ROOT / "dist" / "mcp-server.mjs")],
                input="\n".join(json.dumps(r) for r in reqs) + "\n",
                env=env,
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual(p.returncode, 0, p.stderr)
            resps = {obj["id"]: obj for obj in (json.loads(l) for l in p.stdout.splitlines() if l.strip())}

            d_out = json.loads(resps[2]["result"]["content"][0]["text"])
            d_args = d_out["received_args"]
            brief_val = d_args[d_args.index("--brief") + 1]
            self.assertIn("TARGET FILES:\n- src/rate_limiter.py", brief_val)
            self.assertIn("CONSTRAINTS & INVARIANTS:\nKeep public API intact", brief_val)
            self.assertIn("PASS CRITERIA (MUST VERIFY BEFORE FINISHING):\npython -m unittest exits 0", brief_val)
            self.assertIn("trimmed 4500 chars", d_out["reply"]["last_reply"])
            self.assertEqual(len(d_out["reply"]["new_errors"]), 6)
            self.assertEqual(d_out["reply"]["new_errors_truncated"], 4)
            self.assertEqual(len(d_out["reply"]["changed_files"]), 25)
            self.assertEqual(d_out["reply"]["changed_files_total"], 35)

            s_default = json.loads(resps[3]["result"]["content"][0]["text"])
            self.assertIn("--surgical", s_default["received_args"])
            self.assertNotIn("--full-audit", s_default["received_args"])
            self.assertIn("trimmed 4550 chars", s_default["reply"]["last_reply"])

            s_full = json.loads(resps[4]["result"]["content"][0]["text"])
            self.assertIn("--full-audit", s_full["received_args"])
            self.assertNotIn("--surgical", s_full["received_args"])

        # Also verify bridge cmd_steer injects [SURGICAL FAST-PATH] by default and omits on full_audit=True
        bridge_py = ROOT / "bridge" / "opengravity_bridge.py"
        check_code = f'''
import argparse, io, json, sys
from unittest import mock
sys.path.insert(0, {str(bridge_py.parent)!r})
import opengravity_bridge as ob

sent_prompts = []
def fake_api(cli, method, path, body=None):
    sent_prompts.append(body["text"])
    return (True, {{}})

for full_audit in (False, True):
    args = argparse.Namespace(
        workspace="/tmp/ws_demo", session="ses_x", message="Salah: a. Harusnya: b.",
        message_file=None, agent=None, compact_threshold=80, no_auto_compact=True,
        delivery="steer", out_dir=None, wait=False, timeout=30, no_teach=True,
        teach_topic=None, surgical=True, full_audit=full_audit,
    )
    buf = io.StringIO()
    with mock.patch.object(ob, "find_opencode_cli", return_value="opencode"), \\
         mock.patch.object(ob, "ensure_service", return_value={{"service_running": True}}), \\
         mock.patch.object(ob, "ensure_valid_session_agent", return_value="build"), \\
         mock.patch.object(ob, "api_call", side_effect=fake_api), \\
         mock.patch("sys.stdout", buf):
        ob.cmd_steer(args)
    res = json.loads(buf.getvalue())
    assert res["surgical_fast_path"] is (not full_audit)

assert "[SURGICAL FAST-PATH]" in sent_prompts[0]
assert "[SURGICAL FAST-PATH]" not in sent_prompts[1]
print("BRIDGE_SURGICAL_OK")
'''
        p2 = subprocess.run(["python", "-B", "-c", check_code], capture_output=True, text=True, timeout=20)
        self.assertEqual(p2.returncode, 0, p2.stderr)
        self.assertIn("BRIDGE_SURGICAL_OK", p2.stdout)

    def test_pillar1_tool_pruning_and_prompt_dedup(self):
        nim = json.loads((ROOT / "presets" / "nvidia-nim-3lane.json").read_text(encoding="utf-8"))
        agents = nim["agent"]

        # 3-Lane NIM providers and models preserved
        for lane, env_var in [
            ("nvidia", "{env:NVIDIA_API_KEY}"),
            ("nvidia-2", "{env:NVIDIA_API_KEY_2}"),
            ("nvidia-3", "{env:NVIDIA_API_KEY_3}"),
        ]:
            self.assertEqual(nim["provider"][lane]["options"]["apiKey"], env_var)
            self.assertIn("nvidia/nemotron-3.5-super-vl-120b-a12b", nim["provider"][lane]["models"])

        # build: websearch pruned + prompt deduplicated & concise
        self.assertIs(agents["build"]["tools"].get("websearch"), False)
        self.assertLess(len(agents["build"]["prompt"]), 1200)

        # Read-only planners/scouts: no write/edit/shell/subagent/web/todo tools
        ro_disabled = ["write", "edit", "apply_patch", "bash", "shell", "task", "subagent", "webfetch", "websearch", "todowrite"]
        for name in ("plan", "explore", "architect"):
            t = agents[name]["tools"]
            for tool_key in ro_disabled:
                self.assertIs(t.get(tool_key), False, f"{name} should prune {tool_key}")

        # Read-only QA/media subagents: shell allowed for verification, write/edit/subagent/web/todo/question pruned
        qa_disabled = ["write", "edit", "apply_patch", "task", "subagent", "webfetch", "websearch", "todowrite", "question"]
        for name in ("auditor", "vision", "omni"):
            t = agents[name]["tools"]
            self.assertIs(t.get("bash"), True, f"{name} needs bash")
            self.assertIs(t.get("shell"), True, f"{name} needs shell")
            for tool_key in qa_disabled:
                self.assertIs(t.get(tool_key), False, f"{name} should prune {tool_key}")

        # Parallel worker general: no nested subagent/websearch/question/todowrite
        for tool_key in ("task", "subagent", "websearch", "question", "todowrite"):
            self.assertIs(agents["general"]["tools"].get(tool_key), False, f"general should prune {tool_key}")

    def test_pillar2_subagent_living_brain_diet(self):
        ts = (ROOT / "plugins" / "opengravity-harness.ts").read_text(encoding="utf-8")
        for token in [
            "export function buildSubagentDietBlock",
            "async function isSubagentSession",
            'scope="subagent-diet"',
            "buildLivingBrainBlock(dir, sessionID, firstMsg?.text, isSub)",
            "buildLivingBrainBlock(dir, sessionID, undefined, isSubCompact)",
            "if (!isSub && wsState)",
        ]:
            self.assertIn(token, ts, f"Missing Pillar 2 wiring: {token}")

        node = shutil.which("node")
        if not node:
            self.skipTest("node not installed")

        # Extract real selectRelevantLessons + buildSubagentDietBlock and execute in Node 20
        m_sel = re.search(r"export function selectRelevantLessons\([\s\S]*?\n\}\n", ts)
        m_diet = re.search(r"export function buildSubagentDietBlock\([\s\S]*?\n\}\n", ts)
        self.assertIsNotNone(m_sel, "selectRelevantLessons not found")
        self.assertIsNotNone(m_diet, "buildSubagentDietBlock not found")

        def strip_ts(code: str) -> str:
            code = re.sub(r"\bexport\s+", "", code)
            code = re.sub(r"\):\s*\{[^}]*\}\s*\{", ") {", code)
            code = re.sub(r"\):\s*string\s*\{", ") {", code)
            code = re.sub(r":\s*Array<[^>]+>\s*=", " =", code)
            code = re.sub(r":\s*Set<[^>]+>\s*=", " =", code)
            code = re.sub(r"(\w+)\??:\s*(?:string\s*\|\s*undefined|any\[\]|string\[\]|string|number|boolean|any)(?=[,\)\s=])", r"\1", code)
            return code

        js_src = f"""
const path = require("node:path");
const PREFETCH_STOPWORDS = new Set(["yang","untuk","dengan","this","that","from","make","check"]);
const SECRET_PATTERNS = [/nvapi-[A-Za-z0-9_-]{{20,}}/];
function redactSecrets(text) {{
  let out = String(text || "");
  for (const pat of SECRET_PATTERNS) out = out.replace(new RegExp(pat.source, "g"), "[REDACTED_SECRET]");
  return out;
}}
function detectWorkspaceSkills() {{ return []; }}
{strip_ts(m_sel.group(0))}
{strip_ts(m_diet.group(0))}

const fakeSecret = "nvapi-" + "A1b2C3d4E5".repeat(4);
const lessons = [
  {{ topic: "t-wal", workspace: "ledger_app", verifiedFix: "Keep monotonic seq across compaction; never log " + fakeSecret, source: "antigravity-supervisor", tags: ["wal","teacher-distilled"] }},
  {{ topic: "t-lock", workspace: "ledger_app", verifiedFix: "Order locks deterministically", source: "antigravity-supervisor", tags: ["concurrency","teacher-distilled"] }},
  {{ topic: "t-ast", workspace: "ledger_app", verifiedFix: "Validate AST before scan", source: "antigravity-supervisor", tags: ["query","teacher-distilled"] }},
  {{ topic: "t-extra1", workspace: "other_ws", verifiedFix: "Extra teacher lesson 4", source: "antigravity-supervisor", tags: ["misc","teacher-distilled"] }},
  {{ topic: "t-extra2", workspace: "other_ws", verifiedFix: "Extra teacher lesson 5", source: "antigravity-supervisor", tags: ["misc","teacher-distilled"] }},
  {{ topic: "g-user1", workspace: "ledger_app", verifiedFix: "General non-teacher note", source: "user", tags: ["general"] }},
];

const block = buildSubagentDietBlock(lessons, "/work/ledger_app", "Fix WAL compaction and locks", 3);
if (!block.includes('<orbit-living-brain scope="subagent-diet">')) process.exit(1);
if (!block.includes('<teacher-verified-lessons priority="high">')) process.exit(2);
if (block.includes("<user-profile>") || block.includes("<recent-lessons>") || block.includes("g-user1")) process.exit(3);
if (block.includes(fakeSecret) || !block.includes("[REDACTED_SECRET]")) process.exit(4);
const bulletLines = block.split("\\n").filter(l => l.startsWith("- ["));
if (bulletLines.length !== 3) process.exit(5);
if (!block.includes("[t-wal]") || !block.includes("[t-lock]")) process.exit(6);

// Empty when no teacher lessons exist
const emptyBlock = buildSubagentDietBlock([{{ topic: "g1", verifiedFix: "user only", source: "user" }}], "/work/ledger_app", "test", 3);
if (emptyBlock !== "") process.exit(7);
console.log("PILLAR2_SUBAGENT_DIET_OK");
"""
        p = subprocess.run([node, "-e", js_src], capture_output=True, text=True, timeout=15)
        self.assertEqual(p.returncode, 0, f"stdout={p.stdout}\nstderr={p.stderr}")
        self.assertIn("PILLAR2_SUBAGENT_DIET_OK", p.stdout)

    def test_pillar3_read_less_execute_after_summarizer(self):
        ts = (ROOT / "plugins" / "opengravity-harness.ts").read_text(encoding="utf-8")
        for token in [
            "export function summarizeTestOutput",
            'ctx?.tool?.hook?.("execute.after"',
            'toolName !== "shell" && toolName !== "bash"',
            "summarizeTestOutput(cmd, ev.output)",
            "[OpenGravity read-less:",
        ]:
            self.assertIn(token, ts, f"Missing Pillar 3 wiring: {token}")

        node = shutil.which("node")
        if not node:
            self.skipTest("node not installed")

        # Extract real VERIFY_CMD_RE + isVerificationCommand + summarizeTestOutput from harness TS
        m_block = re.search(
            r"const VERIFY_CMD_RE =[\s\S]*?export function summarizeTestOutput[\s\S]*?\n\}\n",
            ts,
        )
        self.assertIsNotNone(m_block, "summarizeTestOutput block not found")
        code = m_block.group(0)
        code = re.sub(r"\bexport\s+", "", code)
        code = re.sub(r"\):\s*boolean\s*\{", ") {", code)
        code = re.sub(r"\):\s*\{[^}]*\}\s*\{", ") {", code)
        code = re.sub(r":\s*string\[\]\s*=", " =", code)
        code = re.sub(r"(\w+):\s*(?:string|number|boolean)(?=[,\)\s=])", r"\1", code)

        js_src = f"""
{code}

// Case 1: Verbose unittest output with 80 passing lines + 2 real failures + ANSI escapes
const passLines = Array.from({{ length: 80 }}, (_, i) => `test_${{String(i).padStart(2, "0")}}_ok (__main__.Suite.test_${{i}}) ... ok`);
const failBlock = [
  "\\x1b[31mFAIL: test_81_deadlock (__main__.Suite.test_81_deadlock)\\x1b[0m",
  "Traceback (most recent call last):",
  '  File "tests/test_core.py", line 42, in test_81_deadlock',
  "    self.assertEqual(calls, 1)",
  "AssertionError: 2 != 1",
  "",
  "ERROR: test_82_wal (__main__.Suite.test_82_wal)",
  "ValueError: torn tail corrupted",
  "----------------------------------------------------------------------",
  "Ran 82 tests in 0.912s",
  "FAILED (failures=1, errors=1)",
];
const rawVerbose = [...passLines, ...failBlock].join("\\n");
const r1 = summarizeTestOutput("python -B -m unittest discover -s tests -v", rawVerbose);
if (!r1.compressed) process.exit(1);
if (r1.collapsedPassLines < 70) process.exit(2);
if (r1.finalChars >= r1.originalChars * 0.6) process.exit(3);
if (!r1.text.includes("FAIL: test_81_deadlock") || !r1.text.includes("AssertionError: 2 != 1")) process.exit(4);
if (!r1.text.includes("ERROR: test_82_wal") || !r1.text.includes("ValueError: torn tail corrupted")) process.exit(5);
if (!r1.text.includes("FAILED (failures=1, errors=1)")) process.exit(6);
if (r1.text.includes("\\x1b[")) process.exit(7);

// Case 2: Verbose pytest -v all-passing output
const pytestLines = [
  "============================= test session starts =============================",
  ...Array.from({{ length: 90 }}, (_, i) => `tests/test_mod.py::TestMod::test_case_${{i}} PASSED [ ${{i}}% ]`),
  "============================== 90 passed in 1.23s =============================",
];
const r2 = summarizeTestOutput("pytest -v", pytestLines.join("\\n"));
if (!r2.compressed || r2.collapsedPassLines < 80 || !r2.text.includes("90 passed")) process.exit(8);

// Case 3: Short test output untouched
const r3 = summarizeTestOutput("pytest -q", "3 passed in 0.05s");
if (r3.compressed || r3.text !== "3 passed in 0.05s") process.exit(9);

// Case 4: Large non-test shell output untouched
const nonTest = Array.from({{ length: 120 }}, (_, i) => `src/module_${{i}}.py  |  12 ++++++------`).join("\\n");
const r4 = summarizeTestOutput("git diff --stat", nonTest);
if (r4.compressed || r4.text !== nonTest) process.exit(10);

console.log("PILLAR3_READ_LESS_OK", JSON.stringify({{ r1_orig: r1.originalChars, r1_final: r1.finalChars, r1_collapsed: r1.collapsedPassLines, r2_collapsed: r2.collapsedPassLines }}));
"""
        p = subprocess.run([node, "-e", js_src], capture_output=True, text=True, timeout=15)
        self.assertEqual(p.returncode, 0, f"stdout={p.stdout}\nstderr={p.stderr}")
        self.assertIn("PILLAR3_READ_LESS_OK", p.stdout)


if __name__ == "__main__":
    unittest.main(verbosity=2)
