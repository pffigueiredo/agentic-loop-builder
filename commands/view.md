---
description: Watch a running loop.md live — a spinner and elapsed time per running node
argument-hint: <path/to/loop.md> | --run-dir PATH [--interval MS]
---

# loop-builder:view

Watch a `loop.md` run live: read the run folder that `loop-builder:run` writes and paint a spinner with elapsed time for each currently-running node, the previous node's decision, and a terminal summary when the run finishes.

**Run this in a split pane in your own terminal, beside where `loop-builder:run` runs.** The viewer needs a real TTY to animate the spinner in place, and a long loop outlives the Claude Code Bash tool's 10-minute cap — a split pane sidesteps both. It only reads the run folder, so it is safe to start and stop at any point during a run without affecting it.

## Execution

Run with a **Python 3.8+** interpreter (the repo's `python3` if it is 3.8+, otherwise `python3.8`). Point it at the same loop you are running, or at the run folder directly:

```bash
python3.8 ${CLAUDE_PLUGIN_ROOT}/scripts/view_loop.py <path/to/loop.md>
```

```bash
python3.8 ${CLAUDE_PLUGIN_ROOT}/scripts/view_loop.py --run-dir .loop-builder/<loop-stem>
```

- A loop path resolves to that loop's default run folder (`.loop-builder/<loop-stem>/` next to the loop), the same one `loop-builder:run` writes to. Pass `--run-dir` when the run used a custom folder.
- `--interval MS` sets the poll interval in milliseconds (default 250).
- If the run has not started yet, the viewer waits; when the run finishes it stops animating and prints a summary (`done — N node run(s)`, or `failed at <node>: …`). Off a TTY (piped output) it prints milestone lines instead of animating.
- Stop it any time with Ctrl-C — it is read-only.
