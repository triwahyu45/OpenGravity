---
description: Independent read-only QA audit (max 2 rounds)
---
Delegate to `@auditor` (read-only) to inspect git diff, run tests/linters, check secret hygiene, and return strictly `PASS` or `REVISE` with exact `file:line` findings. Stop and escalate to the user if unresolved after 2 rounds.
