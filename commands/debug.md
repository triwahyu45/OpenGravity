---
description: Systematic 4-phase root-cause debugging (no random guessing)
---
Run strict systematic debugging:
1. **Reproduce:** Run the failing command/test and capture the exact error line.
2. **Isolate:** Trace the exact file:line causing the failure (no blind edits).
3. **Minimal Fix:** Apply the smallest surgical patch addressing the root cause.
4. **Verify:** Re-run the failing test + regression tests and report observed exit code.
