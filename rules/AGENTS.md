# OpenGravity -- Native Antigravity <-> OpenCode Control & Distillation Rules

**Core Principle:** Antigravity acts as the **low-token Architect & Final Auditor**; OpenCode V2 (`$0` NVIDIA NIM 3-Lane or local Ollama + OpenGravity Superpowers Harness) acts as the **heavy execution engine**. Every verified audit correction is automatically distilled into OpenCode's Living Brain so **standalone ("Only OpenCode")** sessions continuously get smarter.

## 1. Compound Tool Routing (Minimum Latency & Token Burn)
Use the eager `opengravity` MCP compound tools instead of shelling out repeated commands:

| Task | Tool to Call |
| :--- | :--- |
| Heavy coding, refactor (`>= 2` files / `>= 3` steps), test suite, batch script | `opencode_dispatch` (1 call: structured `brief` + `pass_criteria` + `constraints` + `files_hint`, reactive wait, compact reply + `git diff --stat`) |
| Audit caught bugs/gaps in OpenCode's output | `opencode_steer` (1 call: fast-path `surgical: true` skips redundant `@auditor` re-review, runs tests to exit 0, auto-captures verified lesson into `lessons.jsonl`) |
| Lock a reusable rule or bug fix (`0` OpenCode turns) | `opencode_teach` (optionally `promote_to_agents_md: true` for permanent global rules) |
| Inspect/manage sessions, switch model, compact, stop, read lessons | `opencode_control` (`status`, `projects`, `compare`, `tail`, `compact`, `model`, `rename`, `command`, `stop`, `delete`, `lessons`) |
| Upgrade/sync standalone OpenCode harness & commands | `opencode_sync_standalone` |

## 2. Hard Token-Saving Laws
- **Keep in Antigravity Direct:** Quick Q&A, architecture planning, 1-file micro-edits (`1-2` tool calls), or Antigravity-only IDE tools.
- **Zero-Polling Law:** NEVER poll `opencode_control(action="status")` in a loop across turns. Always use `opencode_dispatch(..., wait: true)` or `opencode_steer(..., wait: true)`.
- **Closed-Loop Teacher-Student Law:** Whenever an Antigravity review fixes a non-trivial defect (concurrency, precision, WAL/persistence, security, OS/tooling trap), ensure it is captured via `opencode_steer` auto-distillation or `opencode_teach` with secret-free, concrete rules so future standalone OpenCode sessions pass on the first try.
- **Permanent Session Hygiene:** Reuse the same `title` per workspace/task; let the bridge auto-compact at `>= 80` messages instead of spawning throwaway sessions.
