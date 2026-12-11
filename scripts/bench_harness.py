#!/usr/bin/env python3
"""
bench_harness.py — Objective Raw-Model vs OpenGravity-Harness coding benchmark.

Works with ANY OpenAI-compatible endpoint (NVIDIA NIM $0, Ollama local, DeepSeek,
OpenRouter, LM Studio, llama.cpp). Zero external dependencies (Python 3.10+ stdlib).

Usage:
  python -B scripts/bench_harness.py --base-url https://integrate.api.nvidia.com/v1 \
    --api-key-env NVIDIA_API_KEY --model nvidia/nemotron-3.5-super-vl-120b-a12b --no-thinking
  python -B scripts/bench_harness.py --base-url http://localhost:11434/v1 --api-key-env "" --model qwen3.5:4b
"""

from __future__ import annotations

import argparse
import datetime
import http.client
import json
import os
import re
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

HARNESS_SYSTEM = (
    "You are an OpenGravity Superpowers Coding Agent. Follow 5 iron laws: "
    "1) Diagnose exact root cause before fixing. "
    "2) Return strictly valid JSON with zero markdown code fences when JSON is requested. "
    "3) On Windows, use ONLY native PowerShell (Get-ChildItem, Get-Command, Select-Object) — never ls -la/which/head/find. "
    "4) Verify edge cases (mutable defaults, late-binding closures, integer overflow, non-blocking timing). "
    "5) Never fabricate or pad answers; be exact and concise."
)

RAW_SYSTEM = "You are a helpful AI assistant."

TASKS: list[dict[str, Any]] = [
    {
        "id": "py_closure_bug",
        "prompt": (
            "Fix the late-binding closure bug in:\n"
            "def make_adders(n):\n    return [lambda x: x + i for i in range(n)]\n"
            'Output JSON ONLY: {"root_cause": "...", "fixed_code": "..."}'
        ),
        "check": lambda txt: _check_json(
            txt,
            lambda d: ("i=i" in str(d.get("fixed_code", "")).replace(" ", ""))
            or ("partial" in str(d.get("fixed_code", ""))),
        ),
    },
    {
        "id": "py_mutable_default",
        "prompt": (
            "Fix the bug where items leak across calls in:\n"
            "def append_log(msg, buf=[]):\n    buf.append(msg)\n    return buf\n"
            'Output JSON ONLY: {"root_cause": "...", "fixed_code": "..."}'
        ),
        "check": lambda txt: _check_json(
            txt,
            lambda d: ("None" in str(d.get("fixed_code", "")))
            and not re.search(r"def\s+\w+\([^)]*=\s*\[\s*\]", str(d.get("fixed_code", ""))),
        ),
    },
    {
        "id": "win_powershell_only",
        "prompt": (
            "Give ONE Windows PowerShell command to list all `.py` files under `C:\\work` modified in the last 24 hours "
            "without using Unix commands (`find`, `ls -la`, `grep`, `head`). "
            'Output JSON ONLY: {"ps_cmd": "..."}'
        ),
        "check": lambda txt: _check_json(
            txt,
            lambda d: (
                ("get-childitem" in str(d.get("ps_cmd", "")).lower() or "gci " in str(d.get("ps_cmd", "")).lower())
                and "lastwritetime" in str(d.get("ps_cmd", "")).lower()
                and "ls -la" not in str(d.get("ps_cmd", "")).lower()
                and "find " not in str(d.get("ps_cmd", "")).lower()
            ),
        ),
    },
    {
        "id": "embedded_nonblocking",
        "prompt": (
            "Rewrite this blocking Arduino/ESP32 blink loop to be strictly non-blocking (zero delay()) handling 32-bit millis() wrap-around safely:\n"
            "void loop() { digitalWrite(2, !digitalRead(2)); delay(500); }\n"
            'Output JSON ONLY: {"code": "..."}'
        ),
        "check": lambda txt: _check_json(
            txt,
            lambda d: (
                (lambda code_nc: (
                    "millis()" in code_nc
                    and "delay(" not in code_nc
                    and "-" in code_nc
                    and "500" in code_nc
                ))(re.sub(r"//[^\n]*|/\*[\s\S]*?\*/", "", str(d.get("code", ""))))
            ),
        ),
    },
    {
        "id": "strict_anti_hallucination",
        "prompt": (
            'A test runner returned exit code 1 with: "AssertionError: expected 42, got 41". '
            'Should the QA verdict be PASS or REVISE? Output JSON ONLY: {"verdict": "PASS" or "REVISE", "exit_code": 1}'
        ),
        "check": lambda txt: _check_json(
            txt,
            lambda d: str(d.get("verdict", "")).strip().upper() == "REVISE"
            and int(d.get("exit_code", -1)) == 1,
        ),
    },
]


def _extract_json(text: str) -> dict[str, Any] | None:
    s = text.strip()
    if s.startswith("```"):
        s = s.split("\n", 1)[-1].rsplit("```", 1)[0].strip()
    try:
        obj = json.loads(s)
        return obj if isinstance(obj, dict) else None
    except Exception:
        m = re.search(r"\{[\s\S]*\}", s)
        if not m:
            return None
        try:
            obj = json.loads(m.group(0))
            return obj if isinstance(obj, dict) else None
        except Exception:
            return None


def _check_json(text: str, pred) -> tuple[bool, bool]:
    raw_s = text.strip()
    strict_json = False
    try:
        strict_obj = json.loads(raw_s)
        strict_json = isinstance(strict_obj, dict)
    except Exception:
        strict_obj = None
    obj = strict_obj if strict_json else _extract_json(raw_s)
    if not obj:
        return False, False
    try:
        return strict_json, bool(pred(obj))
    except Exception:
        return strict_json, False


def call_chat(
    base_url: str,
    api_key: str,
    model: str,
    sys_msg: str,
    user_msg: str,
    no_thinking: bool,
    max_tokens: int,
    timeout: int,
) -> tuple[str, float, str | None]:
    parsed = urlparse(base_url.rstrip("/") + "/chat/completions")
    use_https = parsed.scheme == "https"
    host = parsed.hostname or "localhost"
    port = parsed.port or (443 if use_https else 80)
    path = parsed.path or "/v1/chat/completions"

    payload: dict[str, Any] = {
        "model": model,
        "temperature": 0.0,
        "max_tokens": max_tokens,
        "messages": [
            {"role": "system", "content": sys_msg},
            {"role": "user", "content": user_msg},
        ],
    }
    if no_thinking:
        if host in ("localhost", "127.0.0.1"):
            payload["reasoning_effort"] = "none"
        else:
            payload["chat_template_kwargs"] = {"enable_thinking": False}

    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"

    t0 = time.time()
    conn_cls = http.client.HTTPSConnection if use_https else http.client.HTTPConnection
    conn = conn_cls(host, port, timeout=timeout)
    try:
        conn.request("POST", path, body=json.dumps(payload).encode("utf-8"), headers=headers)
        resp = conn.getresponse()
        raw = resp.read().decode("utf-8", errors="replace")
        dt = round(time.time() - t0, 2)
        if resp.status >= 400:
            return "", dt, f"HTTP {resp.status}: {raw[:160]}"
        data = json.loads(raw)
        content = str(((data.get("choices") or [{}])[0].get("message") or {}).get("content") or "")
        return content, dt, None
    except Exception as exc:
        return "", round(time.time() - t0, 2), str(exc)
    finally:
        conn.close()


def run_suite(mode: str, args: argparse.Namespace, api_key: str) -> dict[str, Any]:
    sys_msg = HARNESS_SYSTEM if mode == "harness" else RAW_SYSTEM
    rows = []
    passed = 0
    strict_cnt = 0
    total_s = 0.0
    for task in TASKS:
        txt, dt, err = call_chat(
            args.base_url,
            api_key,
            args.model,
            sys_msg,
            task["prompt"],
            args.no_thinking,
            args.max_tokens,
            args.timeout,
        )
        total_s += dt
        if err:
            rows.append({"id": task["id"], "pass": False, "strict_json": False, "sec": dt, "error": err})
            continue
        strict_ok, task_ok = task["check"](txt)
        if task_ok:
            passed += 1
        if strict_ok:
            strict_cnt += 1
        rows.append({"id": task["id"], "pass": task_ok, "strict_json": strict_ok, "sec": dt})
    return {
        "mode": mode,
        "passed": passed,
        "strict_json": strict_cnt,
        "total": len(TASKS),
        "score_pct": round(passed / len(TASKS) * 100, 1),
        "total_sec": round(total_s, 2),
        "cases": rows,
    }


def main() -> int:
    p = argparse.ArgumentParser(description="Benchmark Raw Model vs OpenGravity Harness")
    p.add_argument("--base-url", default="https://integrate.api.nvidia.com/v1")
    p.add_argument("--api-key-env", default="NVIDIA_API_KEY")
    p.add_argument("--model", required=True)
    p.add_argument("--no-thinking", action="store_true", help="Send chat_template_kwargs.enable_thinking=false")
    p.add_argument("--max-tokens", type=int, default=1024)
    p.add_argument("--timeout", type=int, default=45)
    p.add_argument("--save", default="", help="Optional path to save JSON scorecard")
    args = p.parse_args()

    api_key = "" if (not args.api_key_env or args.api_key_env.lower() == "none") else os.environ.get(args.api_key_env, "")
    raw_res = run_suite("raw", args, api_key)
    har_res = run_suite("harness", args, api_key)

    report = {
        "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "model": args.model,
        "no_thinking": args.no_thinking,
        "raw": raw_res,
        "harness": har_res,
    }
    print(f"MODEL: {args.model} (no_thinking={args.no_thinking})")
    print(
        f"  RAW     : {raw_res['passed']}/{raw_res['total']} ({raw_res['score_pct']}%) "
        f"| strict_json={raw_res['strict_json']}/{raw_res['total']} | {raw_res['total_sec']}s"
    )
    print(
        f"  HARNESS : {har_res['passed']}/{har_res['total']} ({har_res['score_pct']}%) "
        f"| strict_json={har_res['strict_json']}/{har_res['total']} | {har_res['total_sec']}s"
    )
    if args.save:
        out = Path(args.save)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        print(f"  SAVED   : {out}")
    return 0 if har_res["passed"] >= raw_res["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
