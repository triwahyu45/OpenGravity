#!/usr/bin/env python3
"""
orbit_bridge.py v2.0 — Native OpenCode v2.4.5 API Bridge for Antigravity Supervisor.
- Reuses exact existing OpenCode project/workspace path casing (no duplicate projects!)
- Auto-reuses existing session matching (workspace + title) unless --new is passed
- Sets explicit --title, --agent (default: build), optional --model
- Uses official `opencode-cli.exe api` endpoints:
  * POST   /api/session                  (create with exact title, agent, location)
  * PATCH  /api/session/{id}             (rename / archive)
  * POST   /api/session/{id}/prompt      (launch & native mid-work delivery="steer")
  * POST   /api/session/{id}/interrupt   (clean stop, no taskkill)
  * POST   /api/session/{id}/compact     (auto-compact before context rot)
  * DELETE /api/session/{id}             (clean delete)
- Zero WMI run-process leaks, zero CMD popups, stdlib Python only, 0 MCP overhead.
"""
import argparse
import json
import os
import re
import socket
import sqlite3
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

HOME = Path.home()
OPENCODE_DB = Path(os.environ.get("ORBIT_OPENCODE_DB", HOME / ".local" / "share" / "opencode" / "opencode.db"))
OPENCODE_CFG = Path(os.environ.get("ORBIT_OPENCODE_CFG", HOME / ".config" / "opencode" / "opencode.json"))
OPENCODE_CLI_ROOT = Path(os.environ.get("APPDATA", HOME / "AppData" / "Roaming")) / "ai.opencode.desktop" / "cli"
SERVICE_PORT = int(os.environ.get("ORBIT_OPENCODE_PORT", "28894"))
CREATE_NO_WINDOW = 0x08000000 if os.name == "nt" else 0
LEGACY_DELETED_AGENTS = {"orchestrator", "builder", "explorer", "fast"}
AUTO_COMPACT_MSG_THRESHOLD = 80
ORBIT_MEMORY_DIR = Path(os.environ.get("ORBIT_MEMORY_DIR", HOME / ".config" / "opencode" / "local-memory"))
LESSONS_PATH = ORBIT_MEMORY_DIR / "lessons.jsonl"

SECRET_REDACT_PATTERNS = [
    re.compile(r"nvapi-[A-Za-z0-9_-]{20,}"),
    re.compile(r"ghp_[A-Za-z0-9]{20,}"),
    re.compile(r"github_pat_[A-Za-z0-9_]{20,}"),
    re.compile(r"sk-(?:proj|ant|live)?-?[A-Za-z0-9_-]{16,}"),
    re.compile(r"AIza[0-9A-Za-z_-]{20,}"),
    re.compile(r"(?i)(Bearer\s+)[A-Za-z0-9._-]{20,}"),
    re.compile(r"(?i)((?:api[_-]?key|token|secret|password)\s*[=:]\s*['\"]?)[A-Za-z0-9._-]{16,}"),
]

STEER_CORRECTION_RE = re.compile(
    r"(?i)\b(?:fix|bug|salah|jangan|wajib|harus|harusnya|always|never|instead|revisi|failed|error|missing|regression|replace|strictly|pastikan|jangan\s+pakai|wajib\s+pakai)\b"
)


def redact_secrets(text: str) -> str:
    out = str(text or "")
    for pat in SECRET_REDACT_PATTERNS:
        if pat.groups >= 1:
            out = pat.sub(r"\1[REDACTED_SECRET]", out)
        else:
            out = pat.sub("[REDACTED_SECRET]", out)
    return out


def _workspace_slug(workspace: str | None) -> str:
    if not workspace:
        return ""
    name = Path(str(workspace).rstrip("/\\")).name.strip()
    slug = re.sub(r"[^a-zA-Z0-9_-]+", "-", name).strip("-").lower()
    return slug[:48]


def _base36(n: int) -> str:
    chars = "0123456789abcdefghijklmnopqrstuvwxyz"
    if n <= 0:
        return "0"
    out = []
    while n:
        n, r = divmod(n, 36)
        out.append(chars[r])
    return "".join(reversed(out))


def save_teacher_lesson(
    topic: str,
    mistake: str,
    verified_fix: str,
    tags: list[str] | None = None,
    workspace: str | None = None,
    source: str = "antigravity-supervisor",
    lessons_path: Path | None = None,
) -> dict:
    """Persist a secret-redacted, deduplicated teacher-verified lesson into lessons.jsonl."""
    target = Path(lessons_path) if lessons_path is not None else Path(
        os.environ.get("ORBIT_MEMORY_DIR", str(ORBIT_MEMORY_DIR))
    ) / "lessons.jsonl"

    clean_topic = redact_secrets(re.sub(r"\s+", " ", str(topic or "")).strip())[:100]
    clean_mistake = redact_secrets(re.sub(r"\s+", " ", str(mistake or "")).strip())[:360]
    clean_fix = redact_secrets(re.sub(r"\s+", " ", str(verified_fix or "")).strip())[:480]
    if not clean_topic or not clean_fix:
        return {"saved": False, "reason": "empty_topic_or_fix"}

    ws_slug = _workspace_slug(workspace)
    clean_tags: list[str] = []
    seen_tags: set[str] = set()
    for t in (tags or []) + ([ws_slug] if ws_slug else []) + ["teacher-distilled"]:
        ct = redact_secrets(re.sub(r"[^a-zA-Z0-9_-]+", "-", str(t or "").strip()).strip("-").lower())
        if ct and ct not in seen_tags:
            seen_tags.add(ct)
            clean_tags.append(ct)

    existing: list[dict] = []
    if target.is_file():
        for ln in target.read_text(encoding="utf-8", errors="replace").splitlines():
            if not ln.strip():
                continue
            try:
                obj = json.loads(ln)
                if isinstance(obj, dict):
                    existing.append(obj)
            except Exception:
                continue

    sig_topic = clean_topic.lower()
    sig_fix = clean_fix.lower()[:90]
    for ex in existing:
        ex_t = str(ex.get("topic", "")).strip().lower()
        ex_f = str(ex.get("verifiedFix", "")).strip().lower()
        if ex_f == clean_fix.lower() or (ex_t == sig_topic and ex_f[:90] == sig_fix):
            return {"saved": False, "duplicate": True, "id": ex.get("id"), "path": str(target)}

    now = datetime.now(timezone.utc)
    entry = {
        "id": f"mem_ag_{_base36(int(now.timestamp() * 1000))}",
        "ts": now.strftime("%Y-%m-%dT%H:%M:%S.") + f"{now.microsecond // 1000:03d}Z",
        "topic": clean_topic,
        "mistake": clean_mistake,
        "verifiedFix": clean_fix,
        "tags": clean_tags[:10],
        "workspace": ws_slug,
        "source": str(source or "antigravity-supervisor"),
    }
    target.parent.mkdir(parents=True, exist_ok=True)
    with target.open("a", encoding="utf-8", newline="\n") as fh:
        fh.write(json.dumps(entry, ensure_ascii=False) + "\n")
    return {"saved": True, "duplicate": False, "id": entry["id"], "path": str(target), "entry": entry}


def extract_steer_lesson(
    message: str,
    workspace: str | None = None,
    topic_override: str | None = None,
) -> dict | None:
    """Extract a structured lesson candidate from a supervisor steer message if substantive."""
    clean = re.sub(r"^\[AUTO-STEERING[^\]]*\]\s*", "", str(message or "").strip(), flags=re.I)
    clean_one = re.sub(r"\s+", " ", clean).strip()
    if len(clean_one) < 18:
        return None
    if not topic_override and not STEER_CORRECTION_RE.search(clean_one):
        return None
    ws_slug = _workspace_slug(workspace) or "general"
    topic = (topic_override or f"{ws_slug}-supervisor-audit").strip()
    # Try to split explicit mistake vs fix if user wrote "Mistake: ... Fix: ..." or "Salah: ... Harusnya: ..."
    mistake = f"Supervisor audit correction during steering in {ws_slug}"
    verified_fix = clean_one
    m_split = re.search(r"(?i)(?:mistake|salah|masalah|defect)\s*:\s*(.+?)\s*(?:fix|solusi|harusnya|perbaikan)\s*:\s*(.+)", clean_one)
    if m_split:
        mistake = m_split.group(1).strip()
        verified_fix = m_split.group(2).strip()
    return {
        "topic": topic,
        "mistake": mistake,
        "verified_fix": verified_fix,
        "tags": ["supervisor-steer", "audit-correction"],
        "workspace": workspace,
    }


def find_opencode_cli() -> str:
    candidates = sorted(
        OPENCODE_CLI_ROOT.glob("*/opencode-cli.exe"),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    if candidates:
        return str(candidates[0])
    desktop_cli = Path(os.environ.get("LOCALAPPDATA", HOME / "AppData" / "Local")) / "Programs" / "@opencode-aidesktop" / "resources" / "opencode-cli.exe"
    if desktop_cli.exists():
        return str(desktop_cli)
    raise FileNotFoundError(f"opencode-cli.exe not found under {OPENCODE_CLI_ROOT} or {desktop_cli}")


def is_port_open(host: str = "127.0.0.1", port: int = SERVICE_PORT) -> bool:
    try:
        with socket.create_connection((host, port), timeout=1.5):
            return True
    except OSError:
        return False


def ensure_service(cli_path: str) -> dict:
    if is_port_open():
        return {"service_running": True, "started_now": False}
    if os.name == "nt":
        import base64
        safe_cli = cli_path.replace("'", "''")
        inner = (
            "foreach ($e in [Environment]::GetEnvironmentVariables('Machine').GetEnumerator()) { "
            "if ($e.Key -ieq 'Path' -or [string]::IsNullOrEmpty($e.Value)) { continue }; "
            "if (-not [Environment]::GetEnvironmentVariable($e.Key,'Process')) { [Environment]::SetEnvironmentVariable($e.Key,$e.Value,'Process') } }; "
            "foreach ($e in [Environment]::GetEnvironmentVariables('User').GetEnumerator()) { "
            "if ($e.Key -ieq 'Path' -or [string]::IsNullOrEmpty($e.Value)) { continue }; "
            "[Environment]::SetEnvironmentVariable($e.Key,$e.Value,'Process') }; "
            "$seen = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase); "
            "$parts = New-Object 'System.Collections.Generic.List[string]'; "
            "foreach ($seg in ((@([Environment]::GetEnvironmentVariable('Path','Machine'),[Environment]::GetEnvironmentVariable('Path','User')) -join ';') -split ';')) { "
            "$t = $seg.Trim(); if ($t -and $seen.Add($t)) { [void]$parts.Add($t) } }; "
            "if ($parts.Count -gt 0) { [Environment]::SetEnvironmentVariable('Path',($parts -join ';'),'Process') }; "
            f"Start-Process -FilePath '{safe_cli}' -ArgumentList 'serve','--service' -WindowStyle Hidden"
        )
        enc = base64.b64encode(inner.encode("utf-16-le")).decode("ascii")
        ps_cmd = (
            "$s = (Get-CimClass Win32_ProcessStartup | New-CimInstance -ClientOnly -Property @{ ShowWindow = [uint16]0 }); "
            f"$c = 'powershell.exe -NoProfile -WindowStyle Hidden -EncodedCommand {enc}'; "
            "Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $c; ProcessStartupInformation = $s } | Out-Null"
        )
        subprocess.run(["powershell", "-NoProfile", "-Command", ps_cmd], creationflags=CREATE_NO_WINDOW, check=False)
    else:
        subprocess.Popen([cli_path, "serve", "--service"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    for _ in range(12):
        time.sleep(0.5)
        if is_port_open():
            return {"service_running": True, "started_now": True}
    return {"service_running": False, "started_now": True}


def norm_dir(p: str) -> str:
    return os.path.abspath(p).replace("\\", "/").rstrip("/").lower()


def canonical_workspace(ws: str) -> tuple[str, str | None]:
    """Match an existing OpenCode project worktree case-insensitively to prevent duplicates.
    Returns (canonical_forward_slash_path, matched_project_id_or_None)."""
    abs_ws = os.path.abspath(ws)
    if os.name == "nt" and len(abs_ws) >= 2 and abs_ws[1] == ":":
        abs_ws = abs_ws[0].upper() + abs_ws[1:]
    fallback = abs_ws.replace("\\", "/").rstrip("/")
    target_norm = fallback.lower()

    if OPENCODE_DB.exists():
        try:
            conn = sqlite3.connect(str(OPENCODE_DB))
            rows = conn.execute("SELECT id, worktree FROM project WHERE worktree IS NOT NULL").fetchall()
            conn.close()
            for pid, wt in rows:
                if str(wt).replace("\\", "/").rstrip("/").lower() == target_norm:
                    return str(wt).replace("\\", "/").rstrip("/"), str(pid)
        except Exception:
            pass
    return fallback, None


def find_existing_session(ws_canonical: str, title: str | None = None) -> dict | None:
    """Find matching active session by title in exact workspace OR child subfolder project
    (handles Antigravity parent-folder chats like 'Tri Wahyu -> Line Follower' mapped to
    OpenCode subfolder tab 'LF Ichibot -> Line Follower')."""
    if not OPENCODE_DB.exists() or not title:
        return None
    target_norm = ws_canonical.replace("\\", "/").rstrip("/").lower()
    want = title.strip().lower()
    try:
        conn = sqlite3.connect(str(OPENCODE_DB))
        rows = conn.execute(
            """
            SELECT id, title, directory, project_id, agent, model, time_updated
            FROM session_v2
            WHERE parent_id IS NULL
              AND time_archived IS NULL
              AND lower(trim(title)) = ?
            ORDER BY time_updated DESC LIMIT 20
            """,
            (want,),
        ).fetchall()
        conn.close()
        # Priority 1: exact workspace match
        for sid, stitle, sdir, pid, agent, model, _ in rows:
            dn = str(sdir or "").replace("\\", "/").rstrip("/").lower()
            if dn == target_norm:
                return {"id": sid, "title": stitle, "directory": sdir, "project_id": pid, "agent": agent, "match": "exact_workspace"}
        # Priority 2: child subfolder project or parent project match (Antigravity folder vs OpenCode tab)
        for sid, stitle, sdir, pid, agent, model, _ in rows:
            dn = str(sdir or "").replace("\\", "/").rstrip("/").lower()
            if dn.startswith(target_norm + "/") or target_norm.startswith(dn + "/"):
                return {"id": sid, "title": stitle, "directory": sdir, "project_id": pid, "agent": agent, "match": "subfolder_tab"}
        return None
    except Exception:
        return None


def api_call(cli_path: str, method: str, endpoint: str, body: dict | None = None, timeout: int = 20) -> dict | list | str:
    args = [cli_path, "api", method.upper(), endpoint]
    if body is not None:
        args += ["--data", json.dumps(body, ensure_ascii=False)]
    res = subprocess.run(
        args,
        text=True,
        encoding="utf-8",
        errors="replace",
        capture_output=True,
        timeout=timeout,
        creationflags=CREATE_NO_WINDOW,
    )
    out = (res.stdout or "").lstrip("\ufeff").strip()
    if res.returncode != 0:
        err = (res.stderr or out or f"exit {res.returncode}").strip()
        raise RuntimeError(f"opencode api {method} {endpoint} failed: {err[:400]}")
    if not out:
        return {}
    try:
        return json.loads(out)
    except Exception:
        return out


def get_gpu_info() -> dict | None:
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=utilization.gpu,memory.used,temperature.gpu", "--format=csv,noheader"],
            text=True,
            timeout=3,
            creationflags=CREATE_NO_WINDOW,
        ).strip()
        parts = [x.strip() for x in out.split(",")]
        if len(parts) >= 3:
            return {"util": parts[0], "mem": parts[1], "temp_c": parts[2]}
    except Exception:
        return None
    return None


def parse_model_spec(spec: str | None) -> dict | None:
    """Parse 'provider/model#variant' into OpenCode Model.Ref dict."""
    if not spec:
        return None
    variant = None
    main_part = spec
    if "#" in spec:
        main_part, variant = spec.rsplit("#", 1)
    if "/" not in main_part:
        return None
    provider_id, model_id = main_part.split("/", 1)
    ref = {"providerID": provider_id, "id": model_id}
    if variant:
        ref["variant"] = variant
    return ref


def wait_for_session_reply(
    ws_canon: str,
    sid: str,
    out_dir_rel: str = "",
    timeout_s: int = 900,
    min_wait_s: float = 2.0,
    start_ms: int | None = None,
) -> dict:
    """Block cleanly until OpenCode parent session AND its active child subagents go idle,
    then return OpenCode's exact last reply, subagent states, errors, and changed files.
    Intended to run as a background task in Antigravity so Antigravity wakes reactively
    the exact second OpenCode finishes (0 tokens burned while waiting)."""
    t0 = time.time()
    ref_ms = start_ms if start_ms is not None else int(t0 * 1000) - 2000
    seen_busy = False
    final_state = "timeout"

    while time.time() - t0 < timeout_s:
        elapsed = time.time() - t0
        if OPENCODE_DB.exists():
            try:
                conn = sqlite3.connect(str(OPENCODE_DB))
                cur = conn.cursor()
                prow = cur.execute(
                    "SELECT time_busy, time_idle, idle_outcome, time_updated FROM session_v2 WHERE id=?",
                    (sid,),
                ).fetchone()
                crows = cur.execute(
                    "SELECT id, title, agent, time_busy, time_idle, idle_outcome, time_updated FROM session_v2 WHERE parent_id=? AND time_updated >= ?",
                    (sid, ref_ms),
                ).fetchall()
                conn.close()

                if prow:
                    tb, ti, outc, tu = prow
                    p_busy = bool(tb and (not ti or tb > ti))
                    p_new_activity = bool((tb and tb >= ref_ms) or (ti and ti >= ref_ms) or (tu and tu >= ref_ms))
                    any_child_busy = any(bool(r[3] and (not r[4] or r[3] > r[4])) for r in crows)
                    if p_busy or any_child_busy:
                        seen_busy = True
                    # Done when: past min_wait_s, neither parent nor new children are busy, and we observed either busy->idle OR fresh completion after ref_ms
                    if elapsed >= min_wait_s and not p_busy and not any_child_busy:
                        if seen_busy or (ti and ti >= ref_ms) or (elapsed >= 8.0 and p_new_activity):
                            final_state = outc or "idle"
                            break
            except Exception:
                pass
        time.sleep(2.0)

    # Collect OpenCode's exact final reply, subagents, errors, and changed files
    last_reply = ""
    total_msgs = 0
    subagents = []
    errors = []
    if OPENCODE_DB.exists():
        try:
            conn = sqlite3.connect(str(OPENCODE_DB))
            cur = conn.cursor()
            total_msgs = cur.execute("SELECT count(*) FROM session_message WHERE session_id=?", (sid,)).fetchone()[0]
            # Latest assistant text in parent session
            mrows = cur.execute(
                "SELECT id, seq FROM session_message WHERE session_id=? AND type='assistant' ORDER BY seq DESC LIMIT 6",
                (sid,),
            ).fetchall()
            for mid, _seq in mrows:
                pts = cur.execute("SELECT data FROM session_part WHERE message_id=? AND type='text' ORDER BY ordinal ASC", (mid,)).fetchall()
                txt = "\n".join(json.loads(p[0]).get("text", "").strip() for p in pts if p[0]).strip()
                if txt:
                    last_reply = txt[:1600]
                    break
            crows = cur.execute(
                "SELECT id, title, agent, idle_outcome, time_busy, time_idle FROM session_v2 WHERE parent_id=? AND time_updated >= ? ORDER BY time_updated DESC LIMIT 8",
                (sid, ref_ms),
            ).fetchall()
            sid_list = [sid]
            sub_map = {sid: False}
            for cid, ctitle, cagent, coutc, ctb, cti in crows:
                cbusy = bool(ctb and (not cti or ctb > cti))
                subagents.append({"id": cid, "title": (ctitle or "")[:60], "agent": cagent, "state": "BUSY" if cbusy else (coutc or "idle")})
                sid_list.append(cid)
                sub_map[cid] = True
            ph = ",".join("?" for _ in sid_list)
            erows = cur.execute(
                f"""
                SELECT p.session_id, m.seq, p.data FROM session_part p
                JOIN session_message m ON p.message_id = m.id
                WHERE p.session_id IN ({ph}) AND p.time_created >= ? AND p.type = 'tool' AND p.data LIKE '%"status":"error"%'
                ORDER BY p.time_created DESC LIMIT 5
                """,
                [*sid_list, ref_ms],
            ).fetchall()
            for esid, seq, pdata in erows:
                try:
                    j = json.loads(pdata)
                    errors.append({"session_id": esid, "is_subagent": sub_map.get(esid, False), "seq": seq, "tool": j.get("name"), "err": str(j.get("state", {}).get("error", ""))[:120]})
                except Exception:
                    pass
            conn.close()
        except Exception:
            pass

    changed_files = []
    ws_native = os.path.normpath(ws_canon)
    if out_dir_rel:
        watch_root = Path(ws_native) / out_dir_rel
        if watch_root.exists():
            all_f = []
            ref_sec = ref_ms / 1000.0
            scanned = 0
            skip = {".git", "node_modules", "__pycache__", ".venv", "venv", "dist", "build", ".next"}
            for root, dirs, files in os.walk(watch_root):
                depth = len(Path(root).relative_to(watch_root).parts)
                if depth >= 3:
                    dirs[:] = []
                else:
                    dirs[:] = [d for d in dirs if d not in skip]
                for fn in files:
                    scanned += 1
                    if scanned > 2000:
                        break
                    fp = Path(root) / fn
                    try:
                        st = fp.stat()
                        if st.st_mtime >= ref_sec:
                            all_f.append((st.st_mtime, st.st_size, str(fp.relative_to(ws_native))))
                    except OSError:
                        pass
                if scanned > 2000:
                    break
            all_f.sort(reverse=True)
            for mt, sz, rel in all_f[:8]:
                changed_files.append({"file": rel, "kb": round(sz / 1024, 1), "mtime": datetime.fromtimestamp(mt).strftime("%H:%M:%S")})

    cstats = get_session_compaction_stats(sid)
    msgs_since_compact = cstats["msgs_since_compact"]
    return {
        "session_id": sid,
        "workspace": ws_canon,
        "state": final_state,
        "elapsed_s": round(time.time() - t0, 1),
        "total_msgs": total_msgs,
        "msgs_since_compact": msgs_since_compact,
        "needs_compact": msgs_since_compact >= AUTO_COMPACT_MSG_THRESHOLD,
        "last_reply": last_reply,
        "subagents": subagents,
        "new_errors": errors,
        "changed_files": changed_files,
    }


def cmd_wait(args: argparse.Namespace) -> None:
    ws_canon, _ = canonical_workspace(args.workspace)
    res = wait_for_session_reply(ws_canon, args.session, args.out_dir, timeout_s=args.timeout)
    print(json.dumps({"ok": True, "action": "wait", **res}, ensure_ascii=False, indent=2))


def cmd_launch(args: argparse.Namespace) -> None:
    cli_path = find_opencode_cli()
    svc = ensure_service(cli_path)
    ws_canon, matched_proj = canonical_workspace(args.workspace)
    ws_native = os.path.normpath(ws_canon)

    out_dir = Path(ws_native) / args.out_dir if (args.out_dir and not args.no_handoff and args.out_dir.lower() != "none") else None
    handoff_path = None

    brief_text = args.brief or ""
    if args.brief_file:
        brief_text = Path(args.brief_file).read_text(encoding="utf-8")
    if not brief_text.strip():
        raise SystemExit("ERROR: provide --brief or --brief-file")

    if out_dir is not None:
        out_dir.mkdir(parents=True, exist_ok=True)
        handoff_path = out_dir / "HANDOFF_FROM_ANTIGRAVITY.md"
        handoff_path.write_text(brief_text, encoding="utf-8")

    # Resolve or create session cleanly
    sid = args.session
    reused = False
    title = (args.title or "").strip() or None

    if not sid and title and not args.new:
        existing = find_existing_session(ws_canon, title)
        if existing:
            sid = existing["id"]
            reused = True
            if existing.get("directory"):
                ws_canon = str(existing["directory"]).replace("\\", "/").rstrip("/")
                ws_native = os.path.normpath(ws_canon)
            if existing.get("project_id"):
                matched_proj = existing["project_id"]

    auto_compacted = None
    if not sid:
        payload: dict = {
            "location": {"directory": ws_canon},
            "agent": args.agent,
        }
        if title:
            payload["title"] = title
        mref = parse_model_spec(args.model)
        if mref:
            payload["model"] = mref
        created = api_call(cli_path, "POST", "/api/session", payload)
        if isinstance(created, dict):
            sid = created.get("id") or (created.get("data") if isinstance(created.get("data"), dict) else {}).get("id")
        else:
            sid = None
        if not sid:
            raise RuntimeError(f"Failed to create session: {created}")
        if args.archived:
            api_call(cli_path, "PATCH", f"/api/session/{sid}", {"archived": True})
    else:
        if title:
            api_call(cli_path, "PATCH", f"/api/session/{sid}", {"title": title})
        # Auto-migrate deleted legacy agents (e.g. 'orchestrator') or switch to requested --agent / --model
        ensure_valid_session_agent(cli_path, sid, requested_agent=args.agent)
        mref = parse_model_spec(args.model)
        if mref:
            api_call(cli_path, "POST", f"/api/session/{sid}/model", {"model": mref})
        auto_compacted = auto_compact_if_needed(
            cli_path,
            sid,
            threshold=getattr(args, "compact_threshold", AUTO_COMPACT_MSG_THRESHOLD),
            enabled=not getattr(args, "no_auto_compact", False),
        )

    if handoff_path is not None:
        prompt = (
            f"Baca penuh file `{args.out_dir}/HANDOFF_FROM_ANTIGRAVITY.md` lalu langsung eksekusi. "
            f"ATURAN ISOLASI WAJIB: semua file baru/eksperimen HANYA ditulis di dalam `{args.out_dir}/`, "
            "jangan ubah file baseline di luar zona itu, dan tulis ringkasan metrik riil terbaru ke "
            f"`{args.out_dir}/STATUS.md` setiap milestone selesai."
        )
    else:
        prompt = brief_text.strip()

    send_ms = int(time.time() * 1000) - 500
    prompt_resp = api_call(cli_path, "POST", f"/api/session/{sid}/prompt", {
        "text": prompt,
        "delivery": args.delivery,
    })

    result = {
        "ok": True,
        "action": "launch",
        "workspace": ws_canon,
        "reused_existing_project": bool(matched_proj),
        "project_id": matched_proj,
        "session_id": sid,
        "reused_existing_session": reused,
        "title": title,
        "agent": args.agent,
        "auto_compacted": auto_compacted,
        "out_dir": str(out_dir) if out_dir else None,
        "handoff": str(handoff_path) if handoff_path else None,
        "delivery": args.delivery,
        "prompt_ack": bool(prompt_resp is not None),
        "service": svc,
    }
    if args.wait:
        result["reply"] = wait_for_session_reply(ws_canon, sid, args.out_dir if out_dir else "", timeout_s=args.timeout, start_ms=send_ms)
    print(json.dumps(result, ensure_ascii=False, indent=2))


def get_session_compaction_stats(sid: str) -> dict:
    """Return total_msgs, msgs_since_compact (after latest compaction row), is_busy, and last_compact_seq."""
    res = {"total_msgs": 0, "msgs_since_compact": 0, "is_busy": False, "last_compact_seq": 0}
    if not OPENCODE_DB.exists():
        return res
    try:
        conn = sqlite3.connect(f"file:{OPENCODE_DB}?mode=ro", uri=True)
        cur = conn.cursor()
        res["total_msgs"] = cur.execute("SELECT count(*) FROM session_message WHERE session_id=?", (sid,)).fetchone()[0]
        crow = cur.execute(
            "SELECT MAX(seq) FROM session_message WHERE session_id=? AND type='compaction'",
            (sid,),
        ).fetchone()
        last_cseq = int(crow[0]) if crow and crow[0] is not None else 0
        res["last_compact_seq"] = last_cseq
        res["msgs_since_compact"] = cur.execute(
            "SELECT count(*) FROM session_message WHERE session_id=? AND seq > ?",
            (sid, last_cseq),
        ).fetchone()[0]
        prow = cur.execute("SELECT time_busy, time_idle FROM session_v2 WHERE id=?", (sid,)).fetchone()
        if prow:
            tb, ti = prow
            res["is_busy"] = bool(tb and (not ti or tb > ti))
        conn.close()
    except Exception:
        pass
    return res


def auto_compact_if_needed(
    cli_path: str,
    sid: str,
    threshold: int = AUTO_COMPACT_MSG_THRESHOLD,
    enabled: bool = True,
    timeout_s: int = 75,
) -> dict:
    """Automatically compact an idle session when msgs_since_compact >= threshold before sending a new prompt."""
    if not enabled:
        return {"triggered": False, "reason": "disabled"}
    before = get_session_compaction_stats(sid)
    if before["is_busy"]:
        return {"triggered": False, "reason": "session_busy", "msgs_since_compact": before["msgs_since_compact"]}
    if before["msgs_since_compact"] < threshold:
        return {"triggered": False, "reason": "below_threshold", "msgs_since_compact": before["msgs_since_compact"]}

    t0 = time.time()
    ref_ms = int(t0 * 1000) - 500
    prev_cseq = before["last_compact_seq"]
    try:
        api_call(cli_path, "POST", f"/api/session/{sid}/compact", {"delivery": "steer"})
    except Exception as e:
        return {"triggered": False, "reason": f"compact_api_error: {str(e)[:120]}", "msgs_since_compact": before["msgs_since_compact"]}

    status = "timeout"
    seen_busy = False
    while time.time() - t0 < timeout_s:
        time.sleep(1.5)
        st = get_session_compaction_stats(sid)
        if st["is_busy"]:
            seen_busy = True
        if st["last_compact_seq"] > prev_cseq and not st["is_busy"]:
            status = "compacted"
            break
        # Check if OpenCode settled idle (e.g. compaction.unavailable -> "Nothing to compact yet")
        if OPENCODE_DB.exists():
            try:
                conn = sqlite3.connect(f"file:{OPENCODE_DB}?mode=ro", uri=True)
                row = conn.execute(
                    "SELECT time_idle, idle_outcome FROM session_v2 WHERE id=?",
                    (sid,),
                ).fetchone()
                conn.close()
                if row and not st["is_busy"] and (seen_busy or (row[0] and row[0] >= ref_ms)):
                    if st["last_compact_seq"] > prev_cseq:
                        status = "compacted"
                    else:
                        status = f"settled:{row[1] or 'idle'}"
                    break
            except Exception:
                pass

    after = get_session_compaction_stats(sid)
    return {
        "triggered": True,
        "status": status,
        "elapsed_s": round(time.time() - t0, 1),
        "msgs_before": before["msgs_since_compact"],
        "msgs_after": after["msgs_since_compact"],
        "compact_seq": after["last_compact_seq"],
    }


def get_valid_agents() -> set[str]:
    valid = {"build", "plan"}
    try:
        if OPENCODE_CFG.exists():
            cfg = json.loads(OPENCODE_CFG.read_text(encoding="utf-8"))
            agents = cfg.get("agent") or {}
            if isinstance(agents, dict):
                valid.update(str(k) for k in agents.keys() if k)
    except Exception:
        pass
    return valid


def get_session_agent(sid: str) -> str | None:
    if not OPENCODE_DB.exists():
        return None
    try:
        conn = sqlite3.connect(f"file:{OPENCODE_DB}?mode=ro", uri=True)
        row = conn.execute("SELECT agent FROM session_v2 WHERE id=?", (sid,)).fetchone()
        conn.close()
        return str(row[0]) if row and row[0] else None
    except Exception:
        return None


def ensure_valid_session_agent(cli_path: str, sid: str, requested_agent: str | None = None) -> dict | None:
    """Auto-migrate sessions bound to deleted legacy agents (e.g. 'orchestrator') to 'build', or apply explicit --agent."""
    current = get_session_agent(sid)
    valid = get_valid_agents()
    is_stale = bool(current) and (current in LEGACY_DELETED_AGENTS or current not in valid)
    target = requested_agent or ("build" if is_stale else None)
    if not target:
        return None
    if not is_stale and current == target:
        return None
    try:
        api_call(cli_path, "POST", f"/api/session/{sid}/agent", {"agent": target})
        return {"from": current, "to": target}
    except Exception:
        return None


def cmd_steer(args: argparse.Namespace) -> None:
    cli_path = find_opencode_cli()
    svc = ensure_service(cli_path)
    ws_canon, _ = canonical_workspace(args.workspace)
    ws_native = os.path.normpath(ws_canon)

    msg = args.message
    if args.message_file:
        msg = Path(args.message_file).read_text(encoding="utf-8")
    if not msg or not msg.strip():
        raise SystemExit("ERROR: provide --message or --message-file")

    migrated_agent = ensure_valid_session_agent(cli_path, args.session, requested_agent=getattr(args, "agent", None))
    auto_compacted = auto_compact_if_needed(
        cli_path,
        args.session,
        threshold=getattr(args, "compact_threshold", AUTO_COMPACT_MSG_THRESHOLD),
        enabled=not getattr(args, "no_auto_compact", False),
    )

    is_surgical = bool(getattr(args, "surgical", True)) and not bool(getattr(args, "full_audit", False))
    surgical_note = (
        "\n\n[SURGICAL FAST-PATH]: Apply ONLY the targeted fix(es) above, run the relevant verification/test command "
        "until exit code 0, and reply concisely (<= 5 lines). Skip @architect and full @auditor re-review unless explicitly requested."
        if is_surgical else ""
    )

    steer_path = None
    if args.out_dir:
        out_dir = Path(ws_native) / args.out_dir
        out_dir.mkdir(parents=True, exist_ok=True)
        steer_path = out_dir / "STEER_FROM_ANTIGRAVITY.md"
        steer_path.write_text(f"[AUTO-STEERING DARI SUPERVISOR ANTIGRAVITY]\n\n{msg.strip()}{surgical_note}\n", encoding="utf-8")
        prompt = f"[AUTO-STEERING DARI SUPERVISOR ANTIGRAVITY]\n{msg.strip()}{surgical_note}\n(Tersimpan juga di `{args.out_dir}/STEER_FROM_ANTIGRAVITY.md`.)"
    else:
        prompt = f"[AUTO-STEERING DARI SUPERVISOR ANTIGRAVITY]\n{msg.strip()}{surgical_note}"

    send_ms = int(time.time() * 1000) - 500
    api_call(cli_path, "POST", f"/api/session/{args.session}/prompt", {
        "text": prompt,
        "delivery": args.delivery,
    })
    result = {
        "ok": True,
        "action": "steer",
        "workspace": ws_canon,
        "session_id": args.session,
        "delivery": args.delivery,
        "surgical_fast_path": is_surgical,
        "migrated_agent": migrated_agent,
        "auto_compacted": auto_compacted,
        "steer_file": str(steer_path) if steer_path else None,
        "service": svc,
    }
    if args.wait:
        result["reply"] = wait_for_session_reply(ws_canon, args.session, args.out_dir, timeout_s=args.timeout, start_ms=send_ms)
    if not getattr(args, "no_teach", False):
        should_capture = True
        if args.wait:
            rep = result.get("reply") or {}
            root_errors = [
                e for e in (rep.get("new_errors") or [])
                if not (isinstance(e, dict) and e.get("is_subagent") is True)
            ]
            should_capture = (rep.get("state") == "succeeded") and (len(root_errors) == 0)
        if should_capture:
            cand = extract_steer_lesson(msg, workspace=ws_canon, topic_override=getattr(args, "teach_topic", None))
            if cand:
                result["teacher_lesson"] = save_teacher_lesson(
                    topic=cand["topic"],
                    mistake=cand["mistake"],
                    verified_fix=cand["verified_fix"],
                    tags=cand["tags"],
                    workspace=ws_canon,
                    source="antigravity-supervisor",
                )
    print(json.dumps(result, ensure_ascii=False, indent=2))


def cmd_teach(args: argparse.Namespace) -> None:
    tags = [t.strip() for t in str(args.tags or "").split(",") if t.strip()]
    res = save_teacher_lesson(
        topic=args.topic,
        mistake=args.mistake or "",
        verified_fix=args.fix,
        tags=tags,
        workspace=args.workspace,
        source=args.source,
    )
    print(json.dumps({"ok": True, "action": "teach", **res}, ensure_ascii=False, indent=2))


def cmd_rename(args: argparse.Namespace) -> None:
    cli_path = find_opencode_cli()
    ensure_service(cli_path)
    resp = api_call(cli_path, "PATCH", f"/api/session/{args.session}", {"title": args.title})
    print(json.dumps({"ok": True, "action": "rename", "session_id": args.session, "title": args.title, "resp": resp}, ensure_ascii=False, indent=2))


def cmd_model(args: argparse.Namespace) -> None:
    cli_path = find_opencode_cli()
    ensure_service(cli_path)
    mref = parse_model_spec(args.model)
    if not mref:
        raise SystemExit("ERROR: --model must be 'provider/model' or 'provider/model#variant'")
    resp = api_call(cli_path, "POST", f"/api/session/{args.session}/model", {"model": mref})
    print(json.dumps({"ok": True, "action": "switch_model", "session_id": args.session, "model": mref, "resp": resp}, ensure_ascii=False, indent=2))


def cmd_command(args: argparse.Namespace) -> None:
    cli_path = find_opencode_cli()
    ensure_service(cli_path)
    payload: dict = {"name": args.name.lstrip("/")}
    if args.text:
        payload["text"] = args.text
    resp = api_call(cli_path, "POST", f"/api/session/{args.session}/command", payload)
    print(json.dumps({"ok": True, "action": "command", "session_id": args.session, "command": payload, "resp": resp}, ensure_ascii=False, indent=2))


def cmd_compact(args: argparse.Namespace) -> None:
    cli_path = find_opencode_cli()
    ensure_service(cli_path)
    resp = api_call(cli_path, "POST", f"/api/session/{args.session}/compact", {"delivery": "steer"})
    print(json.dumps({"ok": True, "action": "compact", "session_id": args.session, "resp": resp}, ensure_ascii=False, indent=2))


def cmd_stop(args: argparse.Namespace) -> None:
    cli_path = find_opencode_cli()
    ensure_service(cli_path)
    resp = api_call(cli_path, "POST", f"/api/session/{args.session}/interrupt")
    print(json.dumps({"ok": True, "action": "interrupt", "session_id": args.session, "resp": resp}, ensure_ascii=False, indent=2))


def cmd_delete(args: argparse.Namespace) -> None:
    cli_path = find_opencode_cli()
    ensure_service(cli_path)
    resp = api_call(cli_path, "DELETE", f"/api/session/{args.session}")
    print(json.dumps({"ok": True, "action": "delete", "session_id": args.session, "resp": resp}, ensure_ascii=False, indent=2))


def cmd_compare(args: argparse.Namespace) -> None:
    """Compare Antigravity root/subfolder hierarchy against OpenCode project tabs & sessions."""
    ws_canon, _ = canonical_workspace(args.workspace)
    root_norm = ws_canon.lower()
    tabs = []
    if OPENCODE_DB.exists():
        conn = sqlite3.connect(str(OPENCODE_DB))
        projs = conn.execute(
            "SELECT id, worktree FROM project WHERE worktree IS NOT NULL AND time_archived IS NULL ORDER BY worktree"
        ).fetchall()
        for pid, wt in projs:
            wn = str(wt).replace("\\", "/").rstrip("/").lower()
            if wn == root_norm or wn.startswith(root_norm + "/"):
                srows = conn.execute(
                    """
                    SELECT id, title, agent, idle_outcome,
                           (SELECT count(*) FROM session_message WHERE session_id=session_v2.id)
                    FROM session_v2
                    WHERE parent_id IS NULL AND time_archived IS NULL
                      AND lower(replace(directory,'\\','/')) = ?
                    ORDER BY time_updated DESC LIMIT 8
                    """,
                    (wn,),
                ).fetchall()
                tabs.append({
                    "opencode_tab": os.path.basename(wt) or wt,
                    "path": wt,
                    "project_id": pid[:12],
                    "sessions": [{"id": s[0], "title": s[1], "agent": s[2], "state": s[3] or "active", "msgs": s[4]} for s in srows],
                })
        conn.close()
    print(json.dumps({"antigravity_root": ws_canon, "opencode_tabs_count": len(tabs), "tabs": tabs}, ensure_ascii=False, indent=2))


def cmd_projects(_args: argparse.Namespace) -> None:
    compact = []
    if OPENCODE_DB.exists():
        conn = sqlite3.connect(str(OPENCODE_DB))
        rows = conn.execute("SELECT id, worktree, name FROM project WHERE worktree IS NOT NULL AND time_archived IS NULL ORDER BY time_active DESC").fetchall()
        conn.close()
        for pid, wt, name in rows:
            compact.append({"id": pid, "worktree": wt, "name": name})
    print(json.dumps({"count": len(compact), "projects": compact}, ensure_ascii=False, indent=2))


def cmd_status(args: argparse.Namespace) -> None:
    ws_canon, matched_proj = canonical_workspace(args.workspace)
    ws_native = os.path.normpath(ws_canon)
    ws_norm = ws_canon.lower()
    sessions = []
    tool_errors = []

    if OPENCODE_DB.exists():
        conn = sqlite3.connect(str(OPENCODE_DB))
        cur = conn.cursor()
        if args.session:
            rows = cur.execute(
                """
                SELECT id, parent_id, title, agent, model, idle_outcome, time_busy, time_idle, time_updated
                FROM session_v2
                WHERE id = ? OR parent_id = ?
                ORDER BY time_updated DESC LIMIT 8
                """,
                (args.session, args.session),
            ).fetchall()
        else:
            rows = cur.execute(
                """
                SELECT id, parent_id, title, agent, model, idle_outcome, time_busy, time_idle, time_updated
                FROM session_v2
                WHERE lower(replace(directory,'\\','/')) = ? AND time_archived IS NULL
                ORDER BY time_updated DESC LIMIT 6
                """,
                (ws_norm,),
            ).fetchall()

        for sid, pid_s, title, agent, model_raw, outcome, t_busy, t_idle, t_upd in rows:
            try:
                mj = json.loads(model_raw) if model_raw else {}
                p_id, m_id = mj.get("providerID", ""), mj.get("id", "")
                model_str = f"{p_id}/{m_id}" if (p_id or m_id) else "default"
            except Exception:
                model_str = str(model_raw or "default")
            msg_cnt = cur.execute("SELECT count(*) FROM session_message WHERE session_id=?", (sid,)).fetchone()[0]
            busy = bool(t_busy and (not t_idle or t_busy > t_idle))
            sessions.append({
                "id": sid,
                "is_subagent": bool(pid_s),
                "title": (title or "")[:60],
                "agent": agent or "default",
                "model": model_str,
                "state": "BUSY" if busy else (outcome or "idle"),
                "msgs": msg_cnt,
                "updated": datetime.fromtimestamp(t_upd / 1000).strftime("%H:%M:%S") if t_upd else "",
            })

        if sessions:
            sid_list = [s["id"] for s in sessions]
            sub_map = {s["id"]: s["is_subagent"] for s in sessions}
            placeholders = ",".join("?" for _ in sid_list)
            errs = cur.execute(
                f"""
                SELECT p.session_id, m.seq, p.data FROM session_part p
                JOIN session_message m ON p.message_id = m.id
                WHERE p.session_id IN ({placeholders}) AND p.type = 'tool' AND p.data LIKE '%"status":"error"%'
                ORDER BY p.time_created DESC LIMIT 6
                """,
                sid_list,
            ).fetchall()
            for esid, seq, pdata in errs:
                try:
                    j = json.loads(pdata)
                    tool_errors.append({
                        "session_id": esid,
                        "is_subagent": sub_map.get(esid, False),
                        "seq": seq,
                        "tool": j.get("name"),
                        "err": str(j.get("state", {}).get("error", ""))[:120],
                    })
                except Exception:
                    pass
        conn.close()

    recent_files = []
    if args.out_dir:
        watch_root = Path(ws_native) / args.out_dir
        if watch_root.exists():
            all_f = []
            scanned = 0
            skip = {".git", "node_modules", "__pycache__", ".venv", "venv", "dist", "build", ".next"}
            for root, dirs, files in os.walk(watch_root):
                depth = len(Path(root).relative_to(watch_root).parts)
                if depth >= 3:
                    dirs[:] = []
                else:
                    dirs[:] = [d for d in dirs if d not in skip]
                for fn in files:
                    scanned += 1
                    if scanned > 2000:
                        break
                    fp = Path(root) / fn
                    try:
                        st = fp.stat()
                        all_f.append((st.st_mtime, st.st_size, str(fp.relative_to(ws_native))))
                    except OSError:
                        pass
                if scanned > 2000:
                    break
            all_f.sort(reverse=True)
            for mtime, sz, rel in all_f[:6]:
                recent_files.append({
                    "file": rel,
                    "kb": round(sz / 1024, 1),
                    "mtime": datetime.fromtimestamp(mtime).strftime("%H:%M:%S"),
                })

    print(json.dumps({
        "workspace": ws_canon,
        "project_id": matched_proj,
        "service_port_open": is_port_open(),
        "gpu": get_gpu_info(),
        "sessions": sessions,
        "recent_errors": tool_errors,
        "recent_files": recent_files,
    }, ensure_ascii=False, indent=2))


def cmd_tail(args: argparse.Namespace) -> None:
    if not OPENCODE_DB.exists():
        raise SystemExit(f"DB not found: {OPENCODE_DB}")
    conn = sqlite3.connect(str(OPENCODE_DB))
    cur = conn.cursor()
    rows = cur.execute(
        "SELECT id, type, seq, data FROM session_message WHERE session_id=? AND type IN ('user','assistant') ORDER BY seq DESC LIMIT ?",
        (args.session, args.n),
    ).fetchall()
    out = []
    for mid, mtype, seq, mdata in reversed(rows):
        if mtype == "user":
            d = json.loads(mdata) if mdata else {}
            txt = str(d.get("text") or d.get("content") or "").replace("\n", " ")[:220]
            out.append({"seq": seq, "role": "user", "text": txt})
        else:
            pts = cur.execute("SELECT type, data FROM session_part WHERE message_id=? ORDER BY ordinal ASC", (mid,)).fetchall()
            tools = []
            texts = []
            for pt, pd in pts:
                j = json.loads(pd) if pd else {}
                if pt == "tool":
                    tools.append(f"{j.get('name')}({j.get('state',{}).get('status')})")
                elif pt == "text" and j.get("text"):
                    texts.append(j["text"].strip())
            out.append({
                "seq": seq,
                "role": "assistant",
                "tools": tools[:6],
                "text": " ".join(texts).replace("\n", " ")[:260],
            })
    conn.close()
    print(json.dumps({"session_id": args.session, "messages": out}, ensure_ascii=False, indent=2))


def main() -> None:
    p = argparse.ArgumentParser(description="OpenGravity Bridge -- Antigravity <-> OpenCode V2 Reactive API Bridge + Teacher-Student Distillation (0 MCP overhead)")
    sub = p.add_subparsers(dest="cmd", required=True)

    p_launch = sub.add_parser("launch", help="Reuse or create a named OpenCode session in the exact workspace and send brief")
    p_launch.add_argument("--workspace", required=True)
    p_launch.add_argument("--title", required=True, help="Exact session title (matches Antigravity chat title; auto-reuses if exists)")
    p_launch.add_argument("--out-dir", default="Hasil_OpenCode", help="Isolated output subdir (use --no-handoff or 'none' to skip handoff file)")
    p_launch.add_argument("--no-handoff", action="store_true", help="Send --brief directly without creating a handoff file")
    p_launch.add_argument("--session", default=None, help="Explicit existing OpenCode session ID")
    p_launch.add_argument("--new", action="store_true", help="Force creating a brand-new session even if --title exists")
    p_launch.add_argument("--agent", default="build", help="Native OpenCode V2 agent ID (default: build)")
    p_launch.add_argument("--model", default=None, help="Optional provider/model#variant override")
    p_launch.add_argument("--delivery", choices=["steer", "queue"], default="steer")
    p_launch.add_argument("--archived", action="store_true", help="Mark session archived (for throwaway CI/tests)")
    p_launch.add_argument("--brief", default=None)
    p_launch.add_argument("--brief-file", default=None)
    p_launch.add_argument("--wait", action="store_true", help="Wait reactively until OpenCode & subagents finish, then return reply+files (use in background run_command!)")
    p_launch.add_argument("--timeout", type=int, default=900, help="Max seconds for --wait (default: 900)")
    p_launch.add_argument("--no-auto-compact", action="store_true", help="Skip automatic pre-prompt compaction on long sessions")
    p_launch.add_argument("--compact-threshold", type=int, default=AUTO_COMPACT_MSG_THRESHOLD, help=f"Auto-compact when msgs since last compaction >= N (default: {AUTO_COMPACT_MSG_THRESHOLD})")
    p_launch.set_defaults(func=cmd_launch)

    p_steer = sub.add_parser("steer", help="Send native mid-work [AUTO-STEERING] into an OpenCode session")
    p_steer.add_argument("--workspace", required=True)
    p_steer.add_argument("--session", required=True)
    p_steer.add_argument("--agent", default=None, help="Optional native agent override (deleted legacy agents auto-migrate to build)")
    p_steer.add_argument("--out-dir", default="")
    p_steer.add_argument("--delivery", choices=["steer", "queue"], default="steer")
    p_steer.add_argument("--message", default=None)
    p_steer.add_argument("--message-file", default=None)
    p_steer.add_argument("--wait", action="store_true", help="Wait reactively until OpenCode finishes handling the steering and return its reply")
    p_steer.add_argument("--timeout", type=int, default=900)
    p_steer.add_argument("--no-auto-compact", action="store_true", help="Skip automatic pre-prompt compaction on long sessions")
    p_steer.add_argument("--compact-threshold", type=int, default=AUTO_COMPACT_MSG_THRESHOLD, help=f"Auto-compact when msgs since last compaction >= N (default: {AUTO_COMPACT_MSG_THRESHOLD})")
    p_steer.add_argument("--no-teach", action="store_true", help="Disable auto-capturing supervisor correction into lessons.jsonl")
    p_steer.add_argument("--teach-topic", default=None, help="Explicit topic slug for auto-captured teacher lesson")
    p_steer.add_argument("--surgical", action="store_true", default=True, help="Fast-path surgical fix mode (default: enabled; skips redundant @auditor re-review)")
    p_steer.add_argument("--full-audit", action="store_true", help="Force full @auditor re-review after steering (disables surgical fast-path)")
    p_steer.set_defaults(func=cmd_steer)

    p_teach = sub.add_parser("teach", help="Save a verified Antigravity supervisor lesson into OpenCode Living Brain (0 OpenCode turns)")
    p_teach.add_argument("--topic", required=True, help="Short kebab-case topic slug")
    p_teach.add_argument("--fix", required=True, help="Exact verified rule, fix, or architectural pattern")
    p_teach.add_argument("--mistake", default="", help="What failed or should be avoided")
    p_teach.add_argument("--tags", default="", help="Comma-separated tags (e.g. robotics,esp32,audit)")
    p_teach.add_argument("--workspace", default="", help="Optional workspace path (only basename slug is stored)")
    p_teach.add_argument("--source", default="antigravity-supervisor", help="Lesson source tag (default: antigravity-supervisor)")
    p_teach.set_defaults(func=cmd_teach)

    p_wait = sub.add_parser("wait", help="Reactive watcher: block until OpenCode session & subagents finish, then print reply+files so Antigravity wakes automatically")
    p_wait.add_argument("--workspace", required=True)
    p_wait.add_argument("--session", required=True)
    p_wait.add_argument("--out-dir", default="")
    p_wait.add_argument("--timeout", type=int, default=900)
    p_wait.set_defaults(func=cmd_wait)

    p_rename = sub.add_parser("rename", help="Rename an OpenCode session via PATCH /api/session/{id}")
    p_rename.add_argument("--session", required=True)
    p_rename.add_argument("--title", required=True)
    p_rename.set_defaults(func=cmd_rename)

    p_compact = sub.add_parser("compact", help="Compact a long OpenCode session before context rot")
    p_compact.add_argument("--session", required=True)
    p_compact.set_defaults(func=cmd_compact)

    p_model = sub.add_parser("model", help="Switch session model mid-run (provider/model#variant)")
    p_model.add_argument("--session", required=True)
    p_model.add_argument("--model", required=True, help="e.g. nvidia-2/stepfun-ai/step-5-preview#max")
    p_model.set_defaults(func=cmd_model)

    p_cmd = sub.add_parser("command", help="Run a native OpenCode V2 slash command (/goal, /review, /init)")
    p_cmd.add_argument("--session", required=True)
    p_cmd.add_argument("--name", required=True, help="Native command name (e.g. goal, review, init)")
    p_cmd.add_argument("--text", default="", help="Optional command arguments")
    p_cmd.set_defaults(func=cmd_command)

    p_stop = sub.add_parser("stop", help="Cleanly interrupt an active OpenCode session via /interrupt")
    p_stop.add_argument("--session", required=True)
    p_stop.set_defaults(func=cmd_stop)

    p_del = sub.add_parser("delete", help="Delete an OpenCode session and its children via DELETE /api/session/{id}")
    p_del.add_argument("--session", required=True)
    p_del.set_defaults(func=cmd_delete)

    p_proj = sub.add_parser("projects", help="List existing OpenCode registered projects/workspaces")
    p_proj.set_defaults(func=cmd_projects)

    p_cmp = sub.add_parser("compare", help="Compare Antigravity root/subfolder hierarchy vs OpenCode tabs & sessions")
    p_cmp.add_argument("--workspace", required=True)
    p_cmp.set_defaults(func=cmd_compare)

    p_status = sub.add_parser("status", help="Compact JSON snapshot of OpenCode sessions, files, errors, GPU")
    p_status.add_argument("--workspace", required=True)
    p_status.add_argument("--session", default=None)
    p_status.add_argument("--out-dir", default="")
    p_status.set_defaults(func=cmd_status)

    p_tail = sub.add_parser("tail", help="Read last N compact messages from an OpenCode session")
    p_tail.add_argument("--session", required=True)
    p_tail.add_argument("-n", type=int, default=8)
    p_tail.set_defaults(func=cmd_tail)

    args = p.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
