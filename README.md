# loop-builder

Author, validate, and run multi-step agent orchestrations — sequence, parallel, and bounded loops — as a single Mermaid-in-markdown `loop.md`.

A `loop.md` holds one Mermaid graph plus the prompt for every node. Each node runs as a fresh `claude -p` session; arrows hand named files between nodes; nested nodes run in parallel; loops repeat until a stop-check says stop (with a hard iteration cap). All state lives in a run folder on disk, so a run is inspectable and resumable.

## Commands

- `loop-builder:setup <description>` — turn a plain-text description into a `loop.md` you can redline.
- `loop-builder:validate <loop.md>` — check a `loop.md` is runnable before anything spawns.
- `loop-builder:run <loop.md> [<branch-or-pr>]` — execute the orchestration. The optional branch or PR (branch name, PR number, or PR URL) is fetched and checked out in place so the loop reviews the pushed remote branch. `--dry-run` walks the graph and shows what would spawn, without spawning.
- `loop-builder:view <loop.md>` — watch a running loop live in a split pane: a spinner and elapsed time for each running node, the last decision, and a summary when it finishes. Read-only.

## The format

See `references/loop-format.md` for the `loop.md` grammar, and `assets/example-loop.md` for a worked "review until clean" loop.

## Requirements

The one prerequisite is **Bun on PATH**. The commands run the TypeScript in `src/` directly via Bun (`bun ${CLAUDE_PLUGIN_ROOT}/src/cli.ts <subcommand>`) — no build step, no install, no compiled binary. The runtime is zero-dependency; `typescript` and `vitest` are dev-only dependencies used for typechecking and tests, never shipped or run by users.

## Notes

- The runtime is zero-dependency TypeScript under `src/`; tests run with `bun run test` (typecheck with `bun run typecheck`).
- A node inherits the repo's `CLAUDE.md` and skills (it runs as a normal `claude -p` session), so the same `loop.md` adapts to whatever repo it runs in.
