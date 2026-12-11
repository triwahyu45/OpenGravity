---
trigger: always_on
---

# OpenGravity ? Antigravity <-> OpenCode Token-Saver Delegation Rule

**Architecture:** Use **Antigravity** as the lean Coordinator / Architect / Final Auditor, and offload heavy, multi-file, or repetitive coding/testing/sweeps to **OpenCode + OpenGravity Harness** (`$0` NVIDIA NIM or local Ollama).

## 1. When to Delegate to OpenCode
- **Keep in Antigravity Direct:** Quick Q&A, brainstorming, architecture decisions, or 1-file quick edits (`1-2` tool calls).
- **Auto-Delegate via `opengravity_bridge.py`:** Any refactor, multi-file implementation (`>= 2` files / `>= 3` steps), test sweep, or batch script:
  ```powershell
  python -B "$HOME/.opengravity/bridge/opengravity_bridge.py" launch --workspace "<WORKSPACE>" --title "<Current Chat Title>" --out-dir "OpenGravity_Out" --wait --brief "<TASK + PASS CRITERIA>"
  ```
  Run in background and **end your turn immediately** (`0` Antigravity tokens burned while OpenCode works). Wake up on completion, verify `last_reply` + `changed_files` + `new_errors`, and report concisely.

## 2. Closed-Loop Teacher?Student Auto-Distillation
- **Automatic Steer Capture:** `opengravity_bridge.py steer --wait` automatically distills verified supervisor audit corrections into OpenCode's Living Brain (`lessons.jsonl`, tagged `source="antigravity-supervisor"`, secret-redacted & deduplicated) once OpenCode succeeds with `0` errors.
- **Explicit 1-Line Teach (`0` OpenCode turns):** After auditing OpenCode to `PASS`, lock any reusable architectural rule or bug fix into OpenCode permanently so standalone ("Only OpenCode") sessions inherit it automatically:
  ```powershell
  python -B "$HOME/.opengravity/bridge/opengravity_bridge.py" teach --workspace "<WORKSPACE>" --topic "<slug>" --mistake "<what failed>" --fix "<verified rule/fix>" --tags "<tag1,tag2>"
  ```

## 3. Hard Anti-Polling Rule (Zero Wasted Planner Turns)
- NEVER poll long-running jobs (`kaggle kernels status`, `opengravity_bridge.py status`, CI builds) repeatedly across separate chat turns.
- Either rely on `opengravity_bridge.py launch/steer --wait` (reactive wakeup) OR run ONE background shell wait-loop (`while` + `sleep 45-60s`) until a terminal state (`COMPLETE`/`ERROR`).

## 4. Context Hygiene
- Compact or start a fresh chat before context exceeds `150K` tokens or when switching unrelated sub-tasks.
- Reuse 1 permanent OpenCode session per workspace/title (`--title "<Current Chat Title>"`); the bridge auto-compacts at `>= 80` messages.
