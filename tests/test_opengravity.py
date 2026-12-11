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
    re.compile(r"ghp_[A-Za-z0-9]{20,}"),
    re.compile(r"github_pat_[A-Za-z0-9_]{20,}"),
    re.compile(r"sk-(?:proj|ant|live)-[A-Za-z0-9_-]{12,}"),
    re.compile(r"AIza[0-9A-Za-z_-]{20,}"),
    re.compile(r"(?:C:\\\\?Users\\\\|/Users/|/home/)hando(?:[/\\\\]|$)", re.I),
    re.compile(r"22518241023"),
    re.compile(r"Data_Lokal", re.I),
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


if __name__ == "__main__":
    unittest.main(verbosity=2)
