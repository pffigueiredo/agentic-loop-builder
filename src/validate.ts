// Deterministic pre-run check for a loop.md (zero-dependency; runs under Bun).
//
// Ported from scripts/validate_loop.py. Catches the ways a loop.md is unrunnable
// before any session spawns: it doesn't parse, a loop has no stop-check or no cap,
// an edge names no artifact, or a node that runs has no prompt. The exit-code
// contract is preserved byte-for-byte: exit 0 + "OK" when runnable, exit 1 + a
// problem list, exit 2 on usage/read error.

import { readFileSync } from "node:fs";
import { Graph, LoopParseError, countMermaidBlocks, parseLoop } from "./graph.ts";

// Structural conformance against references/loop-format.md. Empty = runnable.
export function checkLoop(graph: Graph): string[] {
  const problems: string[] = [];
  for (const [nid, node] of graph.nodes) {
    if (graph.outEdges(nid).length > 0 && !node.prompt) {
      problems.push(`node '${nid}' has outgoing edges but no prompt under ## Prompts`);
    }
  }
  for (const edge of graph.edges) {
    if (edge.artifacts.length === 0 && !graph.isTerminal(edge.dst)) {
      problems.push(`edge ${edge.src} -> ${edge.dst} names no artifact`);
    }
  }
  if (hasCycle(graph) && graph.loops.length === 0) {
    problems.push(
      'a loop has no stop-check — put an id{"... (stop after N)"} decision node on the cycle',
    );
  }
  for (const loop of graph.loops) {
    if (loop.cap < 1) {
      problems.push(`stop-check '${loop.stopCheck}' is missing a '(stop after N)' cap`);
    }
    if (loop.exitEdge === null) {
      problems.push(
        `stop-check '${loop.stopCheck}' has no exit edge — the loop can never leave`,
      );
    }
  }
  // A session block runs its members as turns of one live session, so it cannot
  // contain a parallel group (concurrent members can't be sequential turns). Both
  // are subgraphs, so this is a nesting check: a parallel group whose ancestry
  // reaches a session block is rejected. Forks/loops inside a block stay allowed.
  for (const [name, kind] of graph.groupKind) {
    if (kind !== "parallel") {
      continue;
    }
    let parent = graph.groupParent.get(name) ?? null;
    while (parent !== null) {
      if (graph.groupKind.get(parent) === "session") {
        problems.push(
          `parallel group '${name}' is nested inside session block '${parent}' — ` +
            "a session block runs its members as turns of one session and cannot contain a parallel group",
        );
        break;
      }
      parent = graph.groupParent.get(parent) ?? null;
    }
  }
  const loopGates = new Set(graph.loops.map((loop) => loop.stopCheck));
  for (const [nid, node] of graph.nodes) {
    const outs = graph.outEdges(nid);
    if (node.kind !== "decision" || outs.length <= 1 || loopGates.has(nid)) {
      continue;
    }
    const groups = new Set(outs.map((e) => graph.nodes.get(e.dst)!.group));
    const sameGroupFan = groups.size === 1 && !groups.has(null);
    if (!sameGroupFan && !outs.every((e) => e.guard)) {
      problems.push(
        `decision '${nid}' branches to multiple targets but its edges carry no guard ` +
          "(e.g. |yes: file.md|) to route by, and it is not a loop",
      );
    }
  }
  return problems;
}

function hasCycle(graph: Graph): boolean {
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map<string, number>();
  for (const nid of graph.nodes.keys()) {
    color.set(nid, WHITE);
  }

  const visit = (nid: string): boolean => {
    color.set(nid, GRAY);
    for (const edge of graph.outEdges(nid)) {
      const nxt = color.get(edge.dst) ?? WHITE;
      if (nxt === GRAY) {
        return true;
      }
      if (nxt === WHITE && visit(edge.dst)) {
        return true;
      }
    }
    color.set(nid, BLACK);
    return false;
  };

  for (const nid of [...graph.nodes.keys()]) {
    if (color.get(nid) === WHITE && visit(nid)) {
      return true;
    }
  }
  return false;
}

// One source of truth for the exit-code contract (2 usage/read error, 1 bad
// loop, 0 success). Prints the same FAIL:/read-error lines mainValidate did;
// returns the parsed graph only when it would have printed OK. Both `validate`
// and `compile` gate on this so they accept byte-identical input.
export function loadValidatedGraph(path: string): { graph: Graph } | { code: 1 | 2 } {
  let text: string;
  try {
    text = readFileSync(path, { encoding: "utf-8" });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    process.stderr.write(`cannot read ${path}: ${msg}\n`);
    return { code: 2 };
  }
  const blocks = countMermaidBlocks(text);
  if (blocks > 1) {
    process.stderr.write(
      `FAIL: ${path} has ${blocks} \`\`\`mermaid blocks; expected exactly 1\n`,
    );
    return { code: 1 };
  }
  let graph: Graph;
  try {
    graph = parseLoop(text);
  } catch (e) {
    if (e instanceof LoopParseError) {
      process.stderr.write(`FAIL: ${path} does not parse: ${e.message}\n`);
      return { code: 1 };
    }
    throw e;
  }
  const problems = checkLoop(graph);
  if (problems.length > 0) {
    process.stderr.write(`FAIL: ${problems.length} problem(s) in ${path}:\n`);
    for (const problem of problems) {
      process.stderr.write("  - " + problem + "\n");
    }
    return { code: 1 };
  }
  return { graph };
}

export function mainValidate(argv: string[]): number {
  if (argv.length !== 1) {
    process.stderr.write("usage: validate <path/to/loop.md>\n");
    return 2;
  }
  const result = loadValidatedGraph(argv[0]!);
  if ("code" in result) {
    return result.code;
  }
  process.stdout.write("OK\n");
  return 0;
}
