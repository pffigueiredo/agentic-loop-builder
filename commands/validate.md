---
description: Check a loop.md is runnable before anything spawns
argument-hint: <path/to/loop.md>
---

# loop-builder:validate

Validate a `loop.md` against the format contract: does it parse, does every loop have a stop-check with a `(stop after N)` cap, does every edge name an artifact, and does every running node have a prompt.

## Execution

Run the validator with **Bun** (requires `bun` on PATH):

```bash
bun ${CLAUDE_PLUGIN_ROOT}/src/cli.ts validate $ARGUMENTS
```

Report the outcome:

- Exit 0 / `OK` — the loop is runnable.
- Exit 1 — relay each problem line so the user can fix the `loop.md`.

The grammar is documented in `${CLAUDE_PLUGIN_ROOT}/references/loop-format.md`.
