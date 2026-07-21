# loop.md format

A `loop.md` is a single Markdown file that holds **one Mermaid flowchart** (the orchestration graph) **plus the prompt for every node**. It is the canonical spec: `loop-builder:run` executes exactly what the file says, and `loop-builder:validate` checks it is runnable before anything spawns.

## File shape

````markdown
# <title>

<optional one-line description>

```mermaid
flowchart TD
    a["..."] -->|artifact.md| b["..."]
```

## Prompts

### a
<the full prompt for node `a`>

### b
<the full prompt for node `b`>
````

- Exactly one fenced ` ```mermaid ` block. Its first line is a `flowchart` header (`TD`/`TB`/`LR`/...).
- A `## Prompts` section. Each node that runs has a `### <node-id>` subsection whose body is that node's prompt.

## Nodes

| Kind | Syntax | Meaning |
|---|---|---|
| Action | `id["short label"]` | A prompt node. Runs the prompt under `### id`. |
| Stop-check | `id{"short label (stop after N)"}` | A decision node that gates a loop. `(stop after N)` is the mandatory iteration cap. |
| Terminal | `id["done"]` with no outgoing edge and no `### id` prompt | A sentinel that ends a branch. The driver stops here and spawns nothing. |

- A node id is `[A-Za-z_][A-Za-z0-9_]*`.
- Append `:::shared` to an action node (`id["..."]:::shared`) to **reuse the predecessor's session** (`claude -p --resume`) instead of a fresh one. Default is a fresh session per node.
- A label may carry a **light description** on a second line, styled so it reads as a subtitle rather than the name: `id["Name<br/><i><font color='#888'>what this node does</font></i>"]`. The `<br/>` splits the name from the description; the italic + light gray signal "this is a description." Use **single quotes** in the `color` attribute — double quotes clash with the label delimiter. It is optional metadata: it appears in `run --dry-run`, and renders as a dim italic second line wherever Mermaid HTML labels are on (VS Code preview, mermaid.live). A strict renderer that disables them (e.g. GitHub) falls back to plain text without the color. The full prompt still lives under `## Prompts`.

## Edges

- `A -->|file.md| B` — run `A`, then `B`; `B` reads `file.md`. The label is the artifact(s) `B` reads; comma-separate multiple (`-->|a.md, b.md|`).
- Every edge names at least one artifact, **except** an edge into a terminal sentinel, which may be bare (`check --> done`).
- A node with several incoming edges (a join) reads the union of their named artifacts.
- **Optional branch guard:** an edge label may carry a cosmetic guard before the artifacts — `A -->|yes: file.md| B`. The guard (a bare word, no dot — so it never collides with a `.md` filename) is there to label a decision branch on the rendered diagram (e.g. `yes`/`no` out of a stop-check); it is **not** how the driver routes. Routing stays structural (continue re-enters the loop, exit leaves) and by the stop-check's `CONTINUE`/`STOP` verdict. Everything after the first colon is the artifact list. It shows up in `run --dry-run` on the loop's continue/exit lines.

## Parallel

Nodes inside a `subgraph ... end` run **concurrently**:

```mermaid
flowchart TD
    subgraph checks [run in parallel]
        lint["lint"]
        types["types"]
    end
    lint -->|lint.md| summarize["summarize"]
    types -->|types.md| summarize
```

`summarize` becomes ready only when every incoming artifact (`lint.md`, `types.md`) exists, and is handed both.

## Session blocks

A **session block** runs a stretch of nodes as successive turns of **one** live `claude` session, instead of a fresh `claude -p` process per node. The CLI boot + CLAUDE.md/skills/MCP load is paid once for the whole block. This is the opt-in mode for **light, sequential glue** — short steps that mostly chain off the previous one; per-node fresh runs stay the default for heavy, context-hungry work.

A session block is a `subgraph` tagged with a `class <name> session` line, so it renders as a bounded box in any Mermaid viewer while the parser keys on the marker:

```mermaid
flowchart TD
    subgraph debug [debug]
        symptom["symptom"] -->|s.md| conclusive{"conclusive? (stop after 3)"}
        conclusive -->|no: s.md| symptom
        conclusive -->|yes: s.md| out["done"]
    end
    classDef session fill:#fef3c7,stroke:#f59e0b,stroke-dasharray:4 4;
    class debug session
```

- The `classDef session fill:#fef3c7,stroke:#f59e0b,stroke-dasharray:4 4;` gives the block a distinct **amber, dashed** box; a strict monochrome renderer still shows the box and the member labels, so "these steps share one session" reads either way.
- Every node inside the block runs as a turn of the **same session**.
- **Forks and loops are allowed inside a block** — the block changes only *who executes the turns*, not *who routes*. The driver still picks a fork's branch and counts a loop's iterations against the cap, feeding the chosen node to the open session as the next turn.
- A **parallel `subgraph` may not be nested inside a session block** — concurrent members can't run as sequential turns of one session. `validate` rejects that combination.
- **Atomic resume:** the resumable unit is the whole block. An interrupted block re-runs from its **first node** in a new session; `.state.json` is not checkpointed until the cursor leaves the block. The tradeoff: a block wrapping an entire loop re-runs finished iterations on the rare interrupted resume — keep a block small if that re-work matters.

A session block is a **distinct construct** from a parallel `subgraph` (untagged subgraphs keep their parallel meaning). `run --dry-run` shows a block member's session column as `session:<name>`.

## Loops

A **back-edge** (an edge whose target is an earlier node) forms a loop. Every loop must pass through a **stop-check** node:

- The stop-check prompt must instruct the session to end its reply with the single word `CONTINUE` or `STOP`. The driver reads the last such token, case-insensitively.
- The driver follows the stop-check's **continue** edge (the one that re-enters the loop) while the verdict is `CONTINUE` **and** the iteration count is below the cap; on `STOP` or at the cap it follows the **exit** edge (the one that leaves the loop).
- Continue vs. exit is determined structurally: the continue edge's target can reach the stop-check again; the exit edge's cannot.

## Branches (forward decisions)

A decision node can also branch **forward** — pick one of several onward paths without looping. Use this when the choice is "do X or stop / do Y," not "repeat until done."

- Guard every outgoing branch: `gate -->|yes: next.md| review` and `gate -->|no: next.md| done`. The guard word is how the driver routes.
- The decision prompt must end its reply with a branch word matching one of the guards (`yes`/`no`/...). The driver reads the last such word, case-insensitively, and follows the matching edge; several edges sharing that guard fan into one parallel group.
- Fail-safe: if the reply matches no guard, the driver takes a branch that ends the run (a target that is a terminal) when one exists, else the first edge — it never guesses into more work.
- A forward-branch decision has **no back-edge** (it is not a loop, so no cap). `validate` rejects a decision node that branches to several targets without guards.

## Worked example

See `assets/example-loop.md` — "review → check → fix" repeated until a code review is clean, capped at 5 passes.

## State and sessions

- Every node reads its inputs from, and writes its outputs to, a single **run folder** on disk. The run folder is the source of truth, so a run is inspectable mid-flight and resumable.
- Each node runs in a **fresh `claude -p` session** (inheriting the repo's CLAUDE.md and skills) unless marked `:::shared`, which resumes the predecessor's session.
- A node prompt should name the file(s) it writes so downstream edges can read them.
- The run folder holds two control files. `.state.json` is the resumable control state — the cursor, iteration counts, and session ids the driver reads to continue a run. Alongside it, `.progress.jsonl` is an **append-only event log**: one JSON line per node start, end, decision, and the run's completion. It is purely additive — the driver never reads it to resume, so it is safe to ignore or delete — and it is what `loop-builder:view` reads to animate live progress (`--fresh` truncates it, like the rest of the run folder).
