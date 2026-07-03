---
description: Check a loop.md is runnable before anything spawns
argument-hint: <path/to/loop.md>
---

# loop-builder:validate

Validate a `loop.md` against the format contract: does it parse, does every loop have a stop-check with a `(stop after N)` cap, does every edge name an artifact, and does every running node have a prompt.

## Execution

Run the validator with a **Python 3.8+** interpreter — use the repo's `python3` if it is 3.8 or newer, otherwise `python3.8`:

```bash
python3.8 ${CLAUDE_PLUGIN_ROOT}/scripts/validate_loop.py $ARGUMENTS
```

Report the outcome:

- Exit 0 / `OK` — the loop is runnable.
- Exit 1 — relay each problem line so the user can fix the `loop.md`.

The grammar is documented in `${CLAUDE_PLUGIN_ROOT}/references/loop-format.md`.
