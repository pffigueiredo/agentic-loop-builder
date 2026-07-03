---
description: Run a loop.md orchestration (one fresh claude -p session per node)
argument-hint: <path/to/loop.md> [<branch-or-pr>] [--dry-run] [--fresh] [--run-dir PATH]
---

# loop-builder:run

Execute a `loop.md`: walk the graph, run each node as a fresh `claude -p` session, thread named artifacts through a disk run folder, run nested nodes in parallel, and repeat loops until their stop-check says stop (bounded by the cap).

## Execution

Validate first — it is cheap and catches an unrunnable loop before any session spawns:

```bash
python3.8 ${CLAUDE_PLUGIN_ROOT}/scripts/validate_loop.py <path/to/loop.md>
```

When it prints `OK`, run it with a **Python 3.8+** interpreter (the repo's `python3` if it is 3.8+, otherwise `python3.8`). Pass only the loop path and any `--dry-run` / `--fresh` / `--run-dir` flags to the runner:

```bash
python3.8 ${CLAUDE_PLUGIN_ROOT}/scripts/run_loop.py <path/to/loop.md> [--dry-run] [--fresh] [--run-dir PATH]
```

`$ARGUMENTS` may also include an optional **branch or PR to review** — a positional that is neither the loop path nor a flag (e.g. `alice/stack/my-feature`, a PR number, or a PR URL). It is not a runner flag — **never pass it to `run_loop.py`**. When it is present, the loop's nodes must diff that branch, so before running the loop:

1. Resolve it — a bare number or a `/pull/N` URL is a PR (look up its head branch via the GitHub MCP server); otherwise treat it as a branch name.
2. Fetch just that branch from the remote it lives on (e.g. `origin` in universe — see `.isaac/docs/git.md`) and **check it out in place** in the current repo, at the fetched remote head. Do **not** create a worktree. This reviews what's pushed to the remote, not any uncommitted local edits.
3. Run `run_loop.py` as usual. Every `claude -p` node then diffs the now-current branch against its base (the open PR's base if there is one, else the default branch), which is what a review loop reads.

Only check out in place when the current tree is safe to move — no uncommitted tracked changes (untracked files are fine). If it isn't, stop and tell the user rather than risk their work. With no branch/PR arg, the loop runs against the current branch unchanged.

- `--dry-run` walks the graph and prints what would spawn, without spawning.
- A run is resumable: re-run to continue from the on-disk run folder; `--fresh` starts over.
- `--run-dir PATH` sets the run folder (default: `.loop-builder/<loop-stem>/` next to the loop file).

Notes:

- Each node runs as a real `claude -p` session in the current repo, inheriting its `CLAUDE.md` and skills. Set `LOOP_BUILDER_CLI` if the CLI is not `claude`.
- Report the final summary, or relay the `FAIL:` line if a node errored or produced no declared output.
