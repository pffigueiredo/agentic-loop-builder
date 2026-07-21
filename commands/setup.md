---
description: Turn a plain-text description into a runnable loop.md
argument-hint: <description of the loop you want>
---

# loop-builder:setup

Turn the user's plain-text description (`$ARGUMENTS`) into a `loop.md` — a Mermaid orchestration graph plus the per-node prompts — that they can redline and run.

## Steps

1. Read the format contract `${CLAUDE_PLUGIN_ROOT}/references/loop-format.md`, and the worked examples `${CLAUDE_PLUGIN_ROOT}/assets/example-loop.md` (heavy work, per-node) and `${CLAUDE_PLUGIN_ROOT}/assets/session-loop.md` (light sequential glue, one `session` block).
2. From `$ARGUMENTS`, design the orchestration:
   - One action node per step, with a short name **and a light one-line description**: `id["Name<br/><i><font color='#888'>what this node does</font></i>"]`. Keep the description to a phrase — the italic + light gray marks it as a description. Use **single quotes** in the `color` attribute (double quotes break the label). The full prompt still goes under `## Prompts` as `### id`.
   - Name the artifact each edge hands forward: `A -->|file.md| B`. Each prompt should write the file(s) its outgoing edge names.
   - "Do X until Y" → a loop: a back-edge through a stop-check `id{"... (stop after N)"}` whose prompt ends its reply with `CONTINUE` or `STOP`. Always set a cap.
   - "Do X and Y at the same time" → put the independent nodes in a `subgraph ... end` and join them at a downstream node.
   - **Pick an execution mode per stretch.** After laying out the nodes, edges, and loops, decide for each stretch whether to run it as one warm session or leave it per-node:
     - **Per-node fresh runs (the default)** for **long, isolated, context-hungry** steps — building a plan, doing the implementation, running a review. Each step needs a lot of fresh context and benefits from isolation; the startup cost is negligible next to the work. Leave these as plain nodes.
     - **One `session` block** for a **stretch of short steps that mostly chain off the previous one** — e.g. a whole debug loop that reads an error string, resolves the session/region, picks a log store, and maps the failing stage. Here the per-node cold-start dominates, so running the stretch as successive turns of one warm session is the win.
     - **Forks and loops may live inside a `session` block; a parallel `subgraph` may not** (concurrent members can't be turns of one session). `validate` rejects a parallel group nested in a block.
     - **Ask the author when a stretch is medium-weight** and could reasonably go either way, rather than guessing.
   - **Authoring a `session` block:** wrap the stretch in a `subgraph <name> [<name>] ... end`, add `classDef session fill:#fef3c7,stroke:#f59e0b,stroke-dasharray:4 4;` once, and tag the block with `class <name> session`. It renders as a bounded amber/dashed box in any Mermaid viewer; the `class … session` marker is what makes the engine run its members as one warm session. See `assets/session-loop.md`.
3. Write the `loop.md` to the path the user names, or `./loop.md` by default.
4. Validate and repair until it passes (requires **Bun on PATH**):
   ```bash
   bun ${CLAUDE_PLUGIN_ROOT}/src/cli.ts validate <the loop.md you wrote>
   ```
   If it reports problems, fix the `loop.md` and re-run until it prints `OK`.
5. Show the user the result. They can redline it, then `loop-builder:run` it (try `--dry-run` first).

Author only — do not run the loop from `setup`.
