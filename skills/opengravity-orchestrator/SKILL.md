---
name: opengravity-orchestrator
description: Orchestrate OpenCode V2 from Antigravity with low-token compound MCP tools, audit diffs leanly, and distill verified lessons to continuously improve standalone OpenCode.
---

# OpenGravity Orchestrator Playbook

Use this workflow whenever a coding, refactoring, testing, or audit task spans `>= 2` files or `>= 3` implementation steps.

## Step 1 ? Architect & Scope (Antigravity, 1 Lean Turn)
1. Identify the exact target files, public API contracts that must remain intact, edge-case invariants (`Decimal.is_finite()`, monotonic sequences, idempotency payload mismatch, fail-fast AST validation, path containment), and exact verification command (`unittest` / `pytest` / `tsc` / `cargo test`).
2. Call `opencode_dispatch` ONCE with:
   - `workspace`: absolute workspace path
   - `title`: concise permanent session title matching the current task
   - `brief`: concrete scope + invariants + verification command + request for `@auditor` final check
   - `wait`: `true`

## Step 2 ? Lean Final Audit (Antigravity)
1. Inspect the returned `last_reply`, `new_errors`, and `diff_stat` (or delegate to `opencode_auditor` subagent).
2. Read only changed hunks or run a quick verification check if needed ? never re-read the whole codebase.
3. If defects remain:
   - Call `opencode_steer` with crisp `Salah: <defect>. Harusnya: <exact verified fix>` phrasing and `teach_topic: "<kebab-slug>"`.
   - When OpenCode finishes cleanly (`state=succeeded`, `0` new errors), `opencode_steer` automatically distills the rule into OpenCode's Living Brain (`lessons.jsonl`, tagged `source="antigravity-supervisor"`).

## Step 3 ? Promote Reusable Rules for Standalone OpenCode
- If a lesson applies broadly across future projects (e.g., Windows PowerShell conventions, non-blocking embedded firmware, Decimal finite checks, singleflight caching), call `opencode_teach` with `promote_to_agents_md: true` so **Only OpenCode** sessions inherit it even without Antigravity.
- Periodically run `opencode_sync_standalone` to ensure OpenCode's local plugin harness, slash commands, and bridge stay aligned with the latest OpenGravity release.
