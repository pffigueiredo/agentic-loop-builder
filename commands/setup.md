---
description: Turn a plain-text description into a runnable loop.md
argument-hint: <description of the loop you want>
---

# loop-builder:setup

Turn the user's plain-text description (`$ARGUMENTS`) into a `loop.md` — a Mermaid orchestration graph plus the per-node prompts — that they can redline and run.

## Steps

1. Read the format contract `${CLAUDE_PLUGIN_ROOT}/references/loop-format.md`, and the worked example `${CLAUDE_PLUGIN_ROOT}/assets/example-loop.md`.
2. From `$ARGUMENTS`, design the orchestration:
   - One action node per step, with a short name **and a light one-line description**: `id["Name<br/><i><font color='#888'>what this node does</font></i>"]`. Keep the description to a phrase — the italic + light gray marks it as a description. Use **single quotes** in the `color` attribute (double quotes break the label). The full prompt still goes under `## Prompts` as `### id`.
   - Name the artifact each edge hands forward: `A -->|file.md| B`. Each prompt should write the file(s) its outgoing edge names.
   - "Do X until Y" → a loop: a back-edge through a stop-check `id{"... (stop after N)"}` whose prompt ends its reply with `CONTINUE` or `STOP`. Always set a cap.
   - "Do X and Y at the same time" → put the independent nodes in a `subgraph ... end` and join them at a downstream node.
3. Write the `loop.md` to the path the user names, or `./loop.md` by default.
4. Validate and repair until it passes (requires **Bun on PATH**):
   ```bash
   bun ${CLAUDE_PLUGIN_ROOT}/src/cli.ts validate <the loop.md you wrote>
   ```
   If it reports problems, fix the `loop.md` and re-run until it prints `OK`.
5. Show the user the result. They can redline it, then `loop-builder:run` it (try `--dry-run` first).

Author only — do not run the loop from `setup`.
