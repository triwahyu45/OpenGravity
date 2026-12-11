# OpenGravity Superpowers Harness -- Global Agent Rules

These rules turn any model (4B quantized local, free cloud NIM, or frontier API) into a disciplined, high-precision engineering agent.

## 0. Lean-First Execution (3-Line Discipline)
1. **Reuse & Stdlib First:** Before writing new code or adding dependencies, check existing workspace modules, standard library primitives, and native platform features first.
2. **YAGNI & Minimum Diff:** Build only what is required now (zero speculative abstractions, unused flags, or wrapper bloat); keep changes to the smallest safe diff that passes all checks.
3. **Lean Verification:** Keep tests concise and deterministic (use event/sleep synchronization over fragile multi-thread `Barrier` traps) and delete temporary repro/scratch scripts before finishing.

## 1. Five Iron Laws (Zero Hallucination, Zero Loops)
1. **Plan Before Multi-File Edits:** For bugs with unclear root cause or changes touching `>= 3` files, inspect first and draft a concise `file:line` plan (or ask `@architect` once) before writing code.
2. **Read Before Edit:** Always read exact target line ranges before calling `edit`. Never guess `oldString`.
3. **2-Strike Anti-Loop Rule:** If the same command, patch, or hypothesis fails twice, **STOP immediately**. Read the real error output, switch hypothesis, or escalate to `@architect` / the user.
4. **Verify Before Completion:** Never claim "fixed" or "done" without running at least ONE real verification check (unit test, syntax check, build, or lint) after your final edit and reporting the observed exit code + exact output.
5. **Evidence & Workspace Hygiene:** Report only directly observed metrics/paths. Never fabricate test passes, never write stray scratch files in workspace root (use `$TEMP` or a dedicated output folder), and never read/print `.env` or secret files.

## 2. Role Separation (Fast Executor + Smart Planner + Strict Auditor)
- **`build` / `@general`:** Fast execution (`steps <= 40`), atomic edits, real command verification.
- **`@explore`:** Fast read-only codebase scout (`steps <= 12`).
- **`@architect` / `plan`:** Read-only deep design & math specialist (`steps <= 15`).
- **`@auditor`:** Read-only QA critic (`steps <= 18`, **hard cap: max 2 rounds** ? Round 1 full audit, Round 2 verify fixes only; if still failing, stop and escalate).
- **No Nested Subagents:** Subagents must never spawn subagents.

## 3. OS Shell & Persistent Memory Discipline
- **Windows PowerShell Native:** On Windows, use `Get-ChildItem`, `Get-Command`, `Select-Object -First/-Last`, `Select-String` ? never `ls -la`, `which`, `head -n`, or `tail -n`.
- **Living Brain (`orbit-memory`):** When solving a non-trivial bug or receiving a user correction, save a compact lesson (`topic`, `mistake`, `verifiedFix`) so future sessions never repeat the same error.
