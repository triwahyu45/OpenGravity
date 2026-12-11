# OpenGravity — Superpowers Harness & Antigravity ↔ OpenCode Bridge

Turn **any** LLM inside **OpenCode V2** — `$0` free cloud APIs (NVIDIA NIM), 4GB VRAM quantized local models (Ollama / GGUF), or custom OpenAI-compatible endpoints — into a fast, disciplined, anti-loop engineering agent, optionally paired with **Antigravity** to slash paid quota usage.

---

## Why OpenGravity?

Free, small, and quantized coding models rarely fail because they lack coding knowledge — they fail because default agent harnesses let them:
1. **Overthink until truncated (`finishReason="length"`):** Global `reasoningEffort: "high"` + low `output` caps choke tool calls and trigger `ECONNRESET` timeouts.
2. **Loop forever on the same error:** Repeating identical failing edits or Unix commands (`ls -la`, `which`, `head`) on Windows PowerShell.
3. **Stop prematurely on a text promise:** Saying "I will fix/continue next" without executing tool calls or running verification tests.
4. **Hallucinate "Done!" without proof:** Claiming a fix works without running a single real test or syntax check.
5. **Burn main IDE quota on polling & boilerplate:** Polling long jobs across 30+ planner turns instead of waiting reactively.

**OpenGravity fixes all five mechanically** via a native OpenCode V2 plugin (`opengravity-harness.ts`), tuned anti-truncation presets, a zero-polling Teacher–Student bridge (`opengravity_bridge.py`), and reproducible benchmarks (`scripts/bench_harness.py`).

---

## Verified Benchmark Results

### 1. Extreme Mode Engineering Gauntlet (V1 vs V2 — 4-Module Python Robotics & Concurrency, 12 Bugs, SHA-256 Acceptance Suite)

| Metric | V1 Baseline (`thinking` + `8K` out, no harness prompt) | V2 OpenGravity (`#none` + `32K` out + Superpowers) | Improvement |
| :--- | :---: | :---: | :---: |
| **End-to-End Duration** | `404.8s` | **`216.5s`** | **`-46.5%` (`1.87×` faster)** |
| **Worst Single-Turn Latency** | `132.9s` & `91.9s` | **`29.3s`** | **`-78.0%` (zero stalls)** |
| **Output Truncations (`finishReason="length"`)** | `1×` *(22,007-char monologue)* | **`0×`** | **100% eliminated** |
| **Root Reasoning Tokens Wasted** | `18,905` tok (`28` blocks) | **`0` tok** (`0` blocks) | **Zero overthinking** |
| **Root Input Tokens / Tool Calls** | `115,446` tok / `32` tools | **`96,027` tok / `28` tools** | **`-16.8%` input tokens** |
| **Independent `unittest` Score** | `15/15` OK (`12` + `3` edge) | **`16/16` OK** (`12` + `4` edge, `0.017s`) | **100% pass + extra edge case** |
| **Acceptance Suite SHA-256 Integrity** | Intact | **Intact** | Zero test tampering |
| **Independent `@auditor` Verdict** | `PASS` (`30.7s`) | **`PASS`** (`36.3s`, 1 round) | Verified read-only |

### 2. Nightmare Boss Blind Black-Box Progression (V1 → V2 → Teacher-Steered — 5 Modules, Zero Bug Comments, 16 Hidden Tests)

Tested without bug comments or test hints against an external 16-test black-box grader covering WAL crash/torn-tail/CRC/compaction sequence monotonicity, ABBA & self-transfer deadlocks, `Decimal` penny precision, `NaN`/`Inf`/`0`/negative validation, per-key singleflight cache stampede vs cross-key parallelism, AST RCE & path-traversal sandboxing, overdraft WAL isolation, and multi-thread/restart idempotency.

| Stage | `@architect` (550B) & `@auditor` | Visible Tests | Hidden Black-Box Grader (16 Tests) | Key Outcome |
| :--- | :---: | :---: | :---: | :--- |
| **V1 Baseline (No Harness)** | None | `4/4` | **`3/16` (`18.8%`)** | Stopped prematurely after breaking WAL append |
| **V2 Blind (Superpowers v3)** | `@architect` + `@auditor` (`REVISE`) | `26/26` | **`9/16` (`56.3%`)** | Fixed ABBA/self-transfer deadlock, `Decimal` precision, torn/CRC WAL, AST parser |
| **V2 + Steer 1** | Auto-compacted & steered (`360.8s`) | `28/28` | **`15/16` (`93.8%`)** | Fixed WAL monotonic seq, per-key singleflight, AST fail-fast, export dir, `_replay` state |
| **V2 + Steer 2 (Final)** | Auto-compacted & steered (`74.2s`) | **`33/33`** | **`16/16` (`100.0%`)** | Finite check before `<= 0` for `NaN`/`Inf`; lessons auto-saved (`source="antigravity-supervisor"`) |

### 3. Standalone Teacher–Student Transfer Test (New Session, Zero Lesson Keywords in Prompt)
- In a brand-new standalone session (`Standalone Transfer Test`) with a neutral prompt and **no mention** of `is_finite`, `NaN`, `Inf`, or `singleflight`, OpenGravity automatically injected `<teacher-verified-lessons>` (`decimal-nan-inf-is-finite-before-compare` and `systems-hardening-wal-singleflight-ast-replay`), producing `is_finite` validation and per-key singleflight locking on the first attempt (**`3/4` on the external transfer grader**, with the single error caused by `credit(bob, 0.0)` rejecting zero deposit).

### 4. Subagent & Local Model Latency Findings
| Configuration | Result | Notes |
| :--- | :---: | :--- |
| `@auditor` `minimax-m3.1-flash#none` → **`nemotron-3.5-super-vl-120b#none`** | **`99.7s` → `7.0s`** (`14.2×` faster) | Native Lane 3 model avoids 3rd-party queue delays (`PASS`) |
| Ollama local (`/v1/chat/completions`) `qwen3.5:4b` with `reasoning_effort="none"` | **`18.65s–19.51s`** (5 tasks, `5/5` strict JSON) | Passing `"think": false` to Ollama's `/v1` endpoint is ignored and causes stalls; `"reasoning_effort": "none"` disables thinking cleanly |

---

## Core Architecture

```text
OpenGravity/
├── install.ps1                  # One-click Windows installer (auto-backup + preset selector)
├── install.sh                   # One-click Linux / macOS installer
├── presets/
│   ├── nvidia-nim-3lane.json    # $0 Cloud 3-Lane NVIDIA NIM (32K output, #none executors, 550B architect)
│   ├── ollama-local-4gb.json    # 100% Offline 4GB VRAM quantized models (Qwen3.5 4B / Qwen2.5-Coder 3B)
│   ├── ollama-local-8gb.json    # 100% Offline 8-16GB VRAM (Qwen2.5-Coder 14B + Qwen3.5 9B/4B)
│   └── openai-compatible.json   # Bring any API (DeepSeek, OpenRouter, Groq, LM Studio, llama.cpp)
├── plugins/
│   └── opengravity-harness.ts   # 2-Strike Loop Breaker, Win PS Shell Guard, Verify-Before-Completion Gate,
│                                # Anti-Premature-Stop Auto-Continuation, Read-Before-Edit, Context-Matched Living Brain
├── bridge/
│   └── opengravity_bridge.py    # Zero-MCP Antigravity <-> OpenCode V2 bridge + `teach` & auto-distill to lessons.jsonl
├── rules/antigravity/
│   └── opengravity-delegation.md # Drop-in Antigravity token-saver, anti-polling, & Teacher-Student rule
├── prompts/AGENTS.md            # Lean 5-Iron-Laws global agent constitution
├── commands/                    # Superpowers slash commands (/plan, /debug, /verify, /audit, /handoff, /learn)
├── mcp/                         # Portable local MCP servers (memory-server.mjs, web-server.mjs)
├── benchmarks/                  # Real benchmark JSON scorecards (Extreme Gauntlet, Nightmare Boss, Transfer, NIM)
├── scripts/bench_harness.py     # Objective Raw-Model vs OpenGravity-Harness benchmark runner
├── tests/test_opengravity.py    # Offline self-test, preset validation, distillation, & zero-secret hygiene suite
└── .github/workflows/ci.yml     # Automated GitHub Actions verification
```

---

## Quick Start

### 1. Clone & Install

**Windows (PowerShell):**
```powershell
gh repo clone triwahyu45/OpenGravity
cd OpenGravity

# Option A: $0 NVIDIA NIM 3-Lane + Antigravity token-saver bridge
.\install.ps1 -Preset nvidia-free -WithAntigravity
# Or install ONLY the Native Antigravity Plugin (keeps existing opencode.json untouched):
.\install.ps1 -PluginOnly

# Option B: 100% Offline Local 4GB VRAM (Ollama Qwen3.5 4B)
.\install.ps1 -Preset ollama-4gb

# Option C: 100% Offline Local 8-16GB VRAM (Ollama Qwen2.5-Coder 14B)
.\install.ps1 -Preset ollama-8gb

# Option D: Custom OpenAI-compatible API (DeepSeek / OpenRouter / LM Studio)
.\install.ps1 -Preset custom
```

**Linux / macOS (Bash):**
```bash
gh repo clone triwahyu45/OpenGravity
cd OpenGravity
bash install.sh --preset nvidia-free --with-antigravity
```

Existing `~/.config/opencode/opencode.json` and `AGENTS.md` are **automatically backed up** to `~/.config/opencode/.backups/` before any file is overwritten.

### 2. Configure API Key / Local Runtime
- **`nvidia-free`:** Get free API keys from `build.nvidia.com` and export `NVIDIA_API_KEY` (optionally `NVIDIA_API_KEY_2` and `NVIDIA_API_KEY_3` for parallel 3-lane execution).
- **`ollama-4gb` / `ollama-8gb`:** Start Ollama (`ollama serve`) and pull the preset model (e.g., `ollama pull qwen3.5:4b`).
- **`custom`:** Export `OPENGRAVITY_BASE_URL` and `OPENGRAVITY_API_KEY`.

### 3. Benchmark Your Own Model & Run Offline Tests
```bash
# Against $0 NVIDIA NIM:
python -B scripts/bench_harness.py \
  --base-url https://integrate.api.nvidia.com/v1 \
  --api-key-env NVIDIA_API_KEY \
  --model nvidia/nemotron-3.5-super-vl-120b-a12b \
  --no-thinking \
  --save benchmarks/nim_super_vl.json

# Run offline verification & hygiene suite:
python -B -m unittest discover -s tests -v
```

---

## Five Iron Laws Built Into the Harness

1. **Plan First:** For hard bugs or `>=3`-file refactors, diagnose root causes cleanly (or call `@architect` once) before editing.
2. **Read Before Edit:** Plugin enforces reading target files before `edit` so `oldString` patches never fail blindly.
3. **2-Strike Anti-Loop Breaker:** Plugin blocks identical repeated failing tool calls (`#2+`) and forces a new hypothesis or escalation.
4. **Verify Before Completion & Anti-Premature-Stop:** Editing code injects `<verify-before-completion>`, and session idle checks nudge premature text-only stops (`#1–#2`).
5. **Bounded Steps & Max 2 Audit Rounds:** `build`/`@general` `<= 40` steps, `@explore` `<= 12`, `@auditor` `<= 18` with a hard 2-round cap.

---

## License

MIT License — see [LICENSE](LICENSE). Built as an independent open-source harness & bridge for the OpenCode ecosystem.
