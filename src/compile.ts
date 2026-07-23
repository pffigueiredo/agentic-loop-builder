// Compile a validated loop.md graph into a plain self-driving prompt.
//
// Two passes: walk(graph) does ALL control-flow routing → a flat Token[] tape;
// print(tokens) is a decision-free switch → the XML skeleton. The split lets the
// tape be tested for routing separately from print for wording. The walk only
// ROUTES to control flow the parser already found (graph.loops, graph.groups,
// edge.guard, isTerminal, reaches) — it never re-derives it, so the plain
// projection and the driven path (run.ts) agree by construction.

import type { Graph, Loop } from "./graph.ts";
import { reaches } from "./graph.ts";
import { loadValidatedGraph } from "./validate.ts";

type Case = { guard: string; target: string };
export type Token =
  | { k: "workflow"; name: string } | { k: "/workflow" }
  | { k: "step"; id: string; target: string | null; body: string }
  | { k: "gate"; id: string; check: string; cases: Case[] }
  | { k: "branch"; id: string; decide: string; cases: Case[] }
  | { k: "loop"; max: number; enter: string; exit: string } | { k: "/loop" }
  | { k: "parallel"; join: string | null } | { k: "/parallel" }
  | { k: "done" };

// Entry = first node in insertion order — the same entry run.ts falls back to
// (run.ts:206 prefers a zero-in-edge node, else first-inserted; on a loop like
// example-loop.md no node has zero in-edges, so it too lands on the first node).
function entry(graph: Graph): string | null {
  return graph.nodes.keys().next().value ?? null;
}

// Insertion index per node id, for "region's first node" (the loop's enter).
function indexOf(graph: Graph): Map<string, number> {
  const idx = new Map<string, number>();
  let i = 0;
  for (const id of graph.nodes.keys()) idx.set(id, i++);
  return idx;
}

// A loop's region: the stop-check plus every node on a path from the continue
// target back to the stop-check. Same reaches() the driver relies on, so plain
// and driven bound the loop identically. (TDD: region(L).)
function regionOf(graph: Graph, loop: Loop): Set<string> {
  const region = new Set<string>([loop.stopCheck]);
  const from = loop.continueEdge.dst;
  for (const id of graph.nodes.keys()) {
    if (reaches(graph, from, id) && reaches(graph, id, loop.stopCheck)) {
      region.add(id);
    }
  }
  return region;
}

// The single node a parallel group fans into: the union of members' out-edge
// targets outside the set. One node → join="#that"; none → null (omit attr).
// Mirrors run.ts groupJoin but tolerant (no throw): the graph already validated.
function groupJoin(graph: Graph, memberIds: string[]): string | null {
  const memberSet = new Set(memberIds);
  const dsts = new Set<string>();
  for (const m of memberIds) {
    for (const e of graph.outEdges(m)) {
      if (!memberSet.has(e.dst)) dsts.add(e.dst);
    }
  }
  return dsts.size === 1 ? dsts.values().next().value! : null;
}

// Strip a trailing "(stop after N)" cap off a node label for gate/branch text.
function labelText(label: string): string {
  return label.replace(/\s*\(stop\s+after\s+\d+\)\s*$/i, "").trim();
}

function isParallelMember(graph: Graph, id: string): boolean {
  const g = graph.nodes.get(id)!.group;
  return g !== null && graph.groupKind.get(g) === "parallel";
}

// walk follows edges from the entry node in control-flow order and emits the flat
// tape. It is a small state machine — a FIFO worklist of pending cursor nodes plus
// a shared emitted set — not an index scan over graph.nodes (which the gate-first
// counterexample proves is the wrong spine). Processing the worklist front-to-back
// keeps reconverging branch/loop arms in edge order: both arms of a <branch> emit
// before the join node they share, matching the golden. The two enclosing kinds
// (loop, parallel) emit their whole region contiguously between open/close tokens
// via a bounded sub-walk, then enqueue the single node they exit into.
//
// Classification is fixed-priority (parallel-member → loop-enter → terminal →
// guarded-decision → plain step); ties break on graph.edges order (preserved
// because we iterate outEdges, which filters graph.edges in array order).
export function walk(graph: Graph): Token[] {
  const tokens: Token[] = [];
  const emitted = new Set<string>();
  const idx = indexOf(graph);
  const stopChecks = new Set(graph.loops.map((l) => l.stopCheck));

  // enterNode(id) -> Loop, where enter = the region member first in insertion order.
  const loopByEnter = new Map<string, Loop>();
  for (const loop of graph.loops) {
    const region = [...regionOf(graph, loop)];
    const enter = region.sort((a, b) => idx.get(a)! - idx.get(b)!)[0]!;
    loopByEnter.set(enter, loop);
  }

  const queue: string[] = [];
  const enqueue = (id: string | null): void => {
    if (id !== null) queue.push(id);
  };

  const targetOf = (id: string): string | null => {
    const outs = graph.outEdges(id);
    return outs.length === 1 ? outs[0]!.dst : null;
  };

  // Emit the loop region's interior in control-flow order, bounded to the region.
  // The stop-check becomes a <gate> whose cases include the exit target; only
  // in-region successors are followed here — the exit is enqueued by the caller.
  const emitInRegion = (id: string, region: Set<string>): void => {
    if (!region.has(id) || emitted.has(id)) return;
    emitted.add(id);
    if (stopChecks.has(id)) {
      const node = graph.nodes.get(id)!;
      const cases = graph.outEdges(id).map((e) => ({ guard: e.guard ?? "", target: e.dst }));
      tokens.push({ k: "gate", id, check: labelText(node.label), cases });
    } else {
      const node = graph.nodes.get(id)!;
      tokens.push({ k: "step", id, target: targetOf(id), body: node.prompt ?? "" });
    }
    for (const e of graph.outEdges(id)) {
      if (region.has(e.dst)) emitInRegion(e.dst, region);
    }
  };

  const process = (id: string): void => {
    if (emitted.has(id)) return;

    // 1. parallel member -> emit the whole set inside <parallel>, then the join.
    if (isParallelMember(graph, id)) {
      const group = graph.nodes.get(id)!.group!;
      const members = graph.groups.get(group) ?? [];
      tokens.push({ k: "parallel", join: groupJoin(graph, members) });
      for (const m of members) {
        emitted.add(m);
        // Members carry NO target — the <parallel> wrapper owns the single exit.
        tokens.push({ k: "step", id: m, target: null, body: graph.nodes.get(m)!.prompt ?? "" });
      }
      tokens.push({ k: "/parallel" });
      enqueue(groupJoin(graph, members));
      return;
    }

    // 2. loop enter -> emit region inside <loop>, then continue from the exit.
    const loop = loopByEnter.get(id);
    if (loop !== undefined) {
      const region = regionOf(graph, loop);
      const exit = loop.exitEdge ? loop.exitEdge.dst : id; // validated: exitEdge non-null
      tokens.push({ k: "loop", max: loop.cap, enter: id, exit });
      emitInRegion(id, region);
      tokens.push({ k: "/loop" });
      enqueue(loop.exitEdge ? loop.exitEdge.dst : null);
      return;
    }

    // 3. terminal sentinel.
    if (graph.isTerminal(id)) {
      emitted.add(id);
      tokens.push({ k: "done" });
      return;
    }

    const node = graph.nodes.get(id)!;
    const outs = graph.outEdges(id);

    // 4. guarded forward decision (not a loop stop-check) -> <branch>, consumes
    // nothing; arms are ordinary steps enqueued in edge order.
    if (node.kind === "decision" && !stopChecks.has(id) && outs.some((e) => e.guard)) {
      emitted.add(id);
      const cases = outs.map((e) => ({ guard: e.guard ?? "", target: e.dst }));
      tokens.push({ k: "branch", id, decide: labelText(node.label), cases });
      for (const e of outs) enqueue(e.dst);
      return;
    }

    // 5. plain step.
    emitted.add(id);
    tokens.push({ k: "step", id, target: targetOf(id), body: node.prompt ?? "" });
    enqueue(targetOf(id));
  };

  tokens.push({ k: "workflow", name: graph.title ?? "loop" });
  enqueue(entry(graph));
  while (queue.length > 0) {
    process(queue.shift()!);
  }
  tokens.push({ k: "/workflow" });
  return tokens;
}

// The tunable strings. Structure is fixed; wording is locked by the golden files
// and adjustable against real Claude Code runs (a golden update, not a code change).
const PREAMBLE =
  "You are running this workflow yourself, in one session. You own the control " +
  "flow — there is no driver. Do the work described in each <step>, then follow " +
  'that step\'s target="#id" to the next step. Do not skip or reorder steps.';

const parallelInstruction =
  "Use the Task tool to spawn one subagent per step below, run them concurrently, " +
  "and wait for all to finish before continuing to the join target.";

const loopInstruction = (max: number): string =>
  "Repeat this region until the gate below tells you to stop. Track your pass " +
  `count — you are capped at ${max} passes; stop when the gate says stop or when ` +
  `you have finished ${max} passes, whichever comes first.`;

// print folds the tape to a string; one arm per token kind, no control-flow
// decisions. The only loop is over a decision token's cases. Flush-left: nesting
// is conveyed by tags, so no indentation — which keeps the golden stable.
export function print(tokens: Token[]): string {
  const out: string[] = [];
  for (const t of tokens) {
    switch (t.k) {
      case "workflow":
        out.push(`<workflow name="${t.name}">`, PREAMBLE, "");
        break;
      case "/workflow":
        out.push("</workflow>");
        break;
      case "step":
        out.push(t.target ? `<step id="${t.id}" target="#${t.target}">` : `<step id="${t.id}">`);
        out.push(t.body);
        out.push("</step>");
        break;
      case "gate":
        out.push(`<gate id="${t.id}" check="${t.check}">`);
        for (const c of t.cases) out.push(`<case guard="${c.guard}" target="#${c.target}"/>`);
        out.push("</gate>");
        break;
      case "branch":
        out.push(`<branch id="${t.id}" decide="${t.decide}">`);
        for (const c of t.cases) out.push(`<case guard="${c.guard}" target="#${c.target}"/>`);
        out.push("</branch>");
        break;
      case "loop":
        out.push(`<loop max="${t.max}" enter="#${t.enter}" exit="#${t.exit}">`);
        out.push(loopInstruction(t.max));
        break;
      case "/loop":
        out.push("</loop>");
        break;
      case "parallel":
        out.push(t.join ? `<parallel join="#${t.join}">` : "<parallel>");
        out.push(parallelInstruction);
        break;
      case "/parallel":
        out.push("</parallel>");
        break;
      case "done":
        out.push("<done/>");
        break;
    }
  }
  return out.join("\n") + "\n";
}

// compile composes the two passes: walk routes, print words. Trivial by design —
// the split is the point, so the composition carries no logic.
export function compile(graph: Graph): string {
  return print(walk(graph));
}

// The `compile` verb entrypoint. Mirrors mainValidate: own usage line, shared
// gate. On any failure the gate already printed FAIL:/read-error to stderr and we
// emit nothing to stdout, returning its exit code.
export function mainCompile(argv: string[]): number {
  if (argv.length !== 1) {
    process.stderr.write("usage: compile <path/to/loop.md>\n");
    return 2;
  }
  const result = loadValidatedGraph(argv[0]!);
  if ("code" in result) {
    return result.code;
  }
  process.stdout.write(compile(result.graph));
  return 0;
}
