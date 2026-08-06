// Compile a validated loop.md graph into a plain self-driving prompt.
//
// Two passes: walk(graph) does all control-flow routing → a flat Token[] tape;
// print(tokens) is a decision-free switch → the XML skeleton. The walk only
// routes control flow the parser already found, never re-deriving it, so the
// plain projection and the driven path (run.ts) agree by construction.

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

// First node in insertion order — the entry run.ts falls back to when no node has
// zero in-edges, which is every loop.
function entry(graph: Graph): string | null {
  return graph.nodes.keys().next().value ?? null;
}

// Insertion index per node id, for picking a region's first node.
function indexOf(graph: Graph): Map<string, number> {
  const idx = new Map<string, number>();
  let i = 0;
  for (const id of graph.nodes.keys()) idx.set(id, i++);
  return idx;
}

// A loop's region: the stop-check plus every node on a path from the continue
// target back to the stop-check. Same reaches() the driver relies on, so plain
// and driven bound the loop identically.
function regionOf(graph: Graph, loop: Loop): Set<string> {
  const region = new Set<string>([loop.stopCheck]);
  const from = loop.continueEdge.dst;
  for (const id of graph.nodes.keys()) {
    if (reaches(graph, from, id) && reaches(graph, id, loop.stopCheck)) {
      region.add(id);
    }
  }
  // A parallel group is atomic, so a region cannot hold some members and not
  // others — reaches() misses any member with no in-edge of its own. Session
  // groups route individually and are deliberately not closed over.
  for (const [name, members] of graph.groups) {
    if (graph.groupKind.get(name) !== "parallel") continue;
    if (members.some((m) => region.has(m))) {
      for (const m of members) region.add(m);
    }
  }
  return region;
}

// The single node a parallel group fans into, or null when there isn't exactly
// one. Unlike run.ts's groupJoin this never throws — the graph already validated.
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

// walk follows edges from the entry node, not an index scan over graph.nodes: a
// gate-first loop declares its exit node between two body nodes, so declaration
// order would emit that exit inside the loop. Arms are fixed-priority, loop
// before parallel because a node can be both and the loop is then the outer
// construct. Ties break on graph.edges order, preserved via outEdges.
export function walk(graph: Graph): Token[] {
  const tokens: Token[] = [];
  const emitted = new Set<string>();
  const idx = indexOf(graph);
  const stopChecks = new Set(graph.loops.map((l) => l.stopCheck));

  // A loop is entered at its region member first in insertion order.
  const loopByEnter = new Map<string, Loop>();
  for (const loop of graph.loops) {
    const region = [...regionOf(graph, loop)];
    const enter = region.sort((a, b) => idx.get(a)! - idx.get(b)!)[0]!;
    loopByEnter.set(enter, loop);
  }

  const queue: string[] = [];
  const openLoops = new Set<Loop>();
  const enqueue = (id: string | null): void => {
    if (id !== null) queue.push(id);
  };

  const targetOf = (id: string): string | null => {
    const outs = graph.outEdges(id);
    return outs.length === 1 ? outs[0]!.dst : null;
  };

  // One classifier for every node. `region` is null at top level, non-null while
  // emitting a loop's interior; it bounds which successors are followed, never
  // which arms apply, so each construct works in both positions.
  const emit = (id: string, region: Set<string> | null): void => {
    if (emitted.has(id)) return;
    if (region !== null && !region.has(id)) return;

    // Recurse while bounded to keep the region contiguous between its open/close
    // tokens; queue at top level so reconverging branch arms both land before the
    // join node they share. An out-of-region successor is the loop's exit, left
    // for the enclosing caller.
    const advance = (next: string | null): void => {
      if (next === null) return;
      if (region === null) {
        queue.push(next);
      } else if (region.has(next)) {
        emit(next, region);
      }
    };

    // Loop enter. openLoops guards re-entry: opening a loop re-classifies its own
    // enter node, which would match this arm forever.
    const loop = loopByEnter.get(id);
    if (loop !== undefined && !openLoops.has(loop)) {
      openLoops.add(loop);
      const inner = regionOf(graph, loop);
      const exit = loop.exitEdge ? loop.exitEdge.dst : id; // validated: exitEdge non-null
      tokens.push({ k: "loop", max: loop.cap, enter: id, exit });
      emit(id, inner);
      tokens.push({ k: "/loop" });
      advance(loop.exitEdge ? loop.exitEdge.dst : null);
      return;
    }

    if (isParallelMember(graph, id)) {
      const group = graph.nodes.get(id)!.group!;
      const members = graph.groups.get(group) ?? [];
      const join = groupJoin(graph, members);
      tokens.push({ k: "parallel", join });
      for (const m of members) {
        emitted.add(m);
        // Members carry no target — the <parallel> wrapper owns the single exit.
        tokens.push({ k: "step", id: m, target: null, body: graph.nodes.get(m)!.prompt ?? "" });
      }
      tokens.push({ k: "/parallel" });
      advance(join);
      return;
    }

    if (graph.isTerminal(id)) {
      emitted.add(id);
      tokens.push({ k: "done" });
      return;
    }

    const node = graph.nodes.get(id)!;
    const outs = graph.outEdges(id);

    // A stop-check's cases are its continue target(s) plus the loop's exit.
    if (stopChecks.has(id)) {
      emitted.add(id);
      const cases = outs.map((e) => ({ guard: e.guard ?? "", target: e.dst }));
      tokens.push({ k: "gate", id, check: labelText(node.label), cases });
      for (const e of outs) advance(e.dst);
      return;
    }

    // A branch encloses nothing; its arms are ordinary steps in edge order.
    if (node.kind === "decision" && outs.some((e) => e.guard)) {
      emitted.add(id);
      const cases = outs.map((e) => ({ guard: e.guard ?? "", target: e.dst }));
      tokens.push({ k: "branch", id, decide: labelText(node.label), cases });
      for (const e of outs) advance(e.dst);
      return;
    }

    emitted.add(id);
    tokens.push({ k: "step", id, target: targetOf(id), body: node.prompt ?? "" });
    advance(targetOf(id));
  };

  tokens.push({ k: "workflow", name: graph.title ?? "loop" });
  enqueue(entry(graph));
  while (queue.length > 0) {
    emit(queue.shift()!, null);
  }
  tokens.push({ k: "/workflow" });
  return tokens;
}

// Steering wording, tuned against real runs. The goldens lock it, so a revision
// is a golden update rather than a code change.
const PREAMBLE =
  "You are running this workflow yourself, in one session. You own the control " +
  "flow — there is no driver. Do the work described in each <step>, then follow " +
  'that step\'s target="#id" to the next step. Do not skip or reorder steps.';

const PARALLEL_INSTRUCTION =
  "Use the Task tool to spawn one subagent per step below, run them concurrently, " +
  "and wait for all to finish before continuing to the join target.";

const loopInstruction = (max: number): string =>
  "Repeat this region until the gate below tells you to stop. Track your pass " +
  `count — you are capped at ${max} passes; stop when the gate says stop or when ` +
  `you have finished ${max} passes, whichever comes first.`;

// One arm per token kind, no control-flow decisions. Flush-left: tags convey the
// nesting, and no indentation keeps the goldens stable.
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
        out.push(PARALLEL_INSTRUCTION);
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

export function compile(graph: Graph): string {
  return print(walk(graph));
}

// On failure the gate has already written FAIL:/read-error to stderr, and we emit
// nothing to stdout.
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
