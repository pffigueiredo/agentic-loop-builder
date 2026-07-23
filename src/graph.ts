// Parse a loop.md into an orchestration graph.
//
// This is the single parser the plugin owns; validate.ts and run.ts both build
// on parseLoop so there is one grammar, not three. Ported from scripts/_graph.py
// byte-for-byte in behavior: same grammar, same module-level regexes, same
// four-stage pipeline (extract mermaid, extract prompts, parse mermaid, derive
// loops). The format is defined in references/loop-format.md.

export class LoopParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LoopParseError";
  }
}

export type NodeKind = "action" | "decision";

export interface Node {
  id: string;
  label: string;
  description: string | null; // light subtitle: the `<br/><i>...</i>` tail of the label
  kind: NodeKind; // "action" | "decision"
  shared: boolean; // :::shared -> resume predecessor session
  cap: number | null; // decision nodes: from "(stop after N)"
  group: string | null; // subgraph name (parallel group)
  prompt: string | null; // body of the matching `### id` under ## Prompts
}

export interface Edge {
  src: string;
  dst: string;
  artifacts: string[]; // from |a.md, b.md|
  guard: string | null; // cosmetic branch label from |yes: a.md| — shown, not routed on
}

export interface Loop {
  stopCheck: string; // decision node id gating the loop
  cap: number;
  continueEdge: Edge; // followed while verdict is CONTINUE and under the cap
  exitEdge: Edge | null; // followed on STOP or when the cap is reached
}

function newNode(id: string): Node {
  return {
    id,
    label: "",
    description: null,
    kind: "action",
    shared: false,
    cap: null,
    group: null,
    prompt: null,
  };
}

export class Graph {
  title: string | null = null;
  direction: string = "TD";
  nodes: Map<string, Node> = new Map();
  edges: Edge[] = [];
  groups: Map<string, string[]> = new Map(); // subgraph -> node ids
  groupKind: Map<string, "parallel" | "session"> = new Map(); // how a group's members execute; default "parallel"
  groupParent: Map<string, string | null> = new Map(); // subgraph -> enclosing subgraph (for nesting checks)
  loops: Loop[] = [];

  outEdges(nodeId: string): Edge[] {
    return this.edges.filter((e) => e.src === nodeId);
  }

  inEdges(nodeId: string): Edge[] {
    return this.edges.filter((e) => e.dst === nodeId);
  }

  // A node with no outgoing edge and no prompt is a terminal sentinel.
  isTerminal(nodeId: string): boolean {
    const node = this.nodes.get(nodeId);
    return Boolean(node) && this.outEdges(nodeId).length === 0 && !node!.prompt;
  }

  // Map-preserving get-or-create, mirroring dict.setdefault.
  private setdefaultNode(id: string): Node {
    let node = this.nodes.get(id);
    if (node === undefined) {
      node = newNode(id);
      this.nodes.set(id, node);
    }
    return node;
  }

  private setdefaultGroup(name: string): string[] {
    let members = this.groups.get(name);
    if (members === undefined) {
      members = [];
      this.groups.set(name, members);
    }
    return members;
  }
}

// id["label"] with an optional :::class suffix.
const ACTION_RE = /([A-Za-z_]\w*)\["([^"]*)"\](?:\s*:::\s*([A-Za-z_]\w*))?/g;
// id{"label"} or id{label} — a decision node.
const DECISION_RE = /([A-Za-z_]\w*)\{"?([^"}]*)"?\}/g;
// Any node declaration, used to strip declarations down to bare ids before edges.
const STRIP_RE =
  /([A-Za-z_]\w*)(?:\["[^"]*"\]|\{"?[^"}]*"?\})(?:\s*:::\s*[A-Za-z_]\w*)?/g;
const EDGE_LABEL_RE = /^\s*\|([^|]*)\|\s*/;
// Optional cosmetic guard before the artifacts: `|yes: file.md|`. The guard is a
// bare word (letters/digits/space/_/-/slash, no dot — so it can't be a filename)
// used to label a decision branch on the rendered diagram. The driver ignores it
// and routes structurally; everything after the first colon is the artifact list.
const GUARD_RE = /^\s*([A-Za-z][\w /-]*)\s*:\s*(.*)$/;
const LEADING_ID_RE = /^\s*([A-Za-z_]\w*)/;
const TRAILING_ID_RE = /([A-Za-z_]\w*)\s*$/;
const CAP_RE = /stop\s+after\s+(\d+)/i;
const MERMAID_RE = /```mermaid[ \t]*\n([\s\S]*?)\n```/;
const MERMAID_RE_G = /```mermaid[ \t]*\n([\s\S]*?)\n```/g;
const BR_RE = /<br\s*\/?>/i;
const TAG_RE = /<[^>]*>/g; // strip any HTML tag, including attributes like <font color='#888'>

function stripTags(s: string): string {
  return s.replace(TAG_RE, "");
}

// Split a node label into [name, description] on the first <br>.
function splitLabel(raw: string): [string, string | null] {
  const m = BR_RE.exec(raw);
  if (m) {
    const head = raw.slice(0, m.index);
    const tail = raw.slice(m.index + m[0].length);
    const desc = stripTags(tail).trim();
    return [stripTags(head).trim(), desc || null];
  }
  return [stripTags(raw).trim(), null];
}

// Parse a loop.md (Markdown + fenced mermaid + ## Prompts) into a Graph. Pure, no I/O.
// The workflow title is the document's first level-1 heading (`# …`). It lives
// outside the mermaid block, so it reads from the raw text. `/^#[ \t]+/` matches
// a single `#` followed by whitespace, so `## Prompts` and `### id` headings
// never match. Null when absent — compile() falls back to "loop", matching
// run.ts's `graph.title || "loop"`.
function extractTitle(text: string): string | null {
  for (const line of text.split("\n")) {
    const m = /^#[ \t]+(.+?)\s*$/.exec(line);
    if (m) {
      return m[1]!;
    }
  }
  return null;
}

export function parseLoop(text: string): Graph {
  const mermaid = extractMermaid(text);
  const prompts = extractPrompts(text);
  const graph = parseMermaid(mermaid);
  graph.title = extractTitle(text);
  for (const [nodeId, prompt] of prompts) {
    const node = graph.nodes.get(nodeId);
    if (node !== undefined) {
      node.prompt = prompt;
    }
  }
  deriveLoops(graph);
  return graph;
}

export function countMermaidBlocks(text: string): number {
  const matches = text.match(MERMAID_RE_G);
  return matches ? matches.length : 0;
}

function extractMermaid(text: string): string {
  const m = MERMAID_RE.exec(text);
  if (!m) {
    throw new LoopParseError("no ```mermaid block found");
  }
  return m[1]!;
}

// Pull `### <id>` bodies out of the `## Prompts` section.
function extractPrompts(text: string): Map<string, string> {
  const prompts = new Map<string, string>();
  let inPrompts = false;
  let current: string | null = null;
  let buf: string[] = [];

  const flush = (): void => {
    if (current !== null) {
      prompts.set(current, buf.join("\n").trim());
    }
  };

  for (const line of text.split("\n")) {
    const h3 = /^###\s+(\S+)/.exec(line);
    const h2 = h3 ? null : /^##\s+(.+)/.exec(line);
    if (h2) {
      flush();
      current = null;
      buf = [];
      inPrompts = h2[1]!.trim().toLowerCase() === "prompts";
      continue;
    }
    if (inPrompts && h3) {
      flush();
      current = h3[1]!.trim();
      buf = [];
      continue;
    }
    if (inPrompts && current !== null) {
      buf.push(line);
    }
  }
  flush();
  return prompts;
}

function stripComment(line: string): string {
  const idx = line.indexOf("%%");
  return idx !== -1 ? line.slice(0, idx) : line;
}

function rstrip(s: string): string {
  return s.replace(/\s+$/, "");
}

function parseMermaid(body: string): Graph {
  const graph = new Graph();
  let sawHeader = false;
  const groupStack: string[] = [];
  for (const raw of body.split("\n")) {
    const line = rstrip(stripComment(raw));
    if (line.trim() === "") {
      continue;
    }
    const header = /^\s*flowchart\s+(TB|TD|BT|RL|LR)\b/.exec(line);
    if (header) {
      graph.direction = header[1]!;
      sawHeader = true;
      continue;
    }
    const sub = /^\s*subgraph\s+(\S+)/.exec(line);
    if (sub) {
      const name = sub[1]!.trim().replace(/^"|"$/g, "");
      const parent = groupStack.length > 0 ? groupStack[groupStack.length - 1]! : null;
      groupStack.push(name);
      if (!graph.groups.has(name)) {
        graph.groups.set(name, []);
      }
      if (!graph.groupKind.has(name)) {
        graph.groupKind.set(name, "parallel"); // default; a `class <name> session` line upgrades it
      }
      if (!graph.groupParent.has(name)) {
        graph.groupParent.set(name, parent);
      }
      continue;
    }
    if (/^\s*end\b/.exec(line)) {
      if (groupStack.length > 0) {
        groupStack.pop();
      }
      continue;
    }
    // `class <name> session` marks a subgraph as a session block (one warm session
    // across its members). Every other `class`/`classDef` line is styling we skip.
    const cls = /^\s*class\s+([A-Za-z_]\w*)\s+session\b/.exec(line);
    if (cls) {
      graph.groupKind.set(cls[1]!, "session");
      continue;
    }
    if (/^\s*(click|style|linkStyle|classDef|class|direction)\b/.exec(line)) {
      continue;
    }
    readNodes(line, graph, groupStack.length > 0 ? groupStack[groupStack.length - 1]! : null);
    readEdges(line, graph);
  }
  if (!sawHeader) {
    throw new LoopParseError("no `flowchart` header found — not a flow diagram");
  }
  if (graph.nodes.size === 0) {
    throw new LoopParseError("flow has no nodes");
  }
  return graph;
}

interface NodeMatch {
  start: number;
  kind: NodeKind;
  m: RegExpMatchArray;
}

function readNodes(line: string, graph: Graph, group: string | null): void {
  // Process declarations left-to-right so node insertion order matches the
  // diagram — the first-declared node is the run entry.
  const matches: NodeMatch[] = [];
  for (const m of line.matchAll(DECISION_RE)) {
    matches.push({ start: m.index!, kind: "decision", m });
  }
  for (const m of line.matchAll(ACTION_RE)) {
    matches.push({ start: m.index!, kind: "action", m });
  }
  // Stable sort by start position; decisions were pushed first so they win ties.
  matches.sort((a, b) => a.start - b.start);
  for (const { kind, m } of matches) {
    const nid = m[1]!;
    const raw = m[2]!;
    const [name, desc] = splitLabel(raw);
    // setdefault(nid) then mutate — preserves insertion order.
    const node = getOrCreate(graph, nid);
    node.label = name;
    node.description = desc;
    if (kind === "decision") {
      node.kind = "decision";
      const cap = CAP_RE.exec(raw);
      node.cap = cap ? parseInt(cap[1]!, 10) : null;
    } else {
      // A decision node declared elsewhere on the same line wins its kind.
      if (node.kind !== "decision") {
        node.kind = "action";
      }
      if (m[3] === "shared") {
        node.shared = true;
      }
    }
    assignGroup(graph, node, group);
  }
}

function getOrCreate(graph: Graph, id: string): Node {
  let node = graph.nodes.get(id);
  if (node === undefined) {
    node = newNode(id);
    graph.nodes.set(id, node);
  }
  return node;
}

function assignGroup(graph: Graph, node: Node, group: string | null): void {
  if (group === null) {
    return;
  }
  node.group = group;
  let members = graph.groups.get(group);
  if (members === undefined) {
    members = [];
    graph.groups.set(group, members);
  }
  if (!members.includes(node.id)) {
    members.push(node.id);
  }
}

// Peel an optional `guard: artifacts` prefix off an edge label. A guard is a bare
// word (no dot); absent a guard-shaped prefix the whole label is artifacts.
function splitGuard(label: string): [string | null, string] {
  const m = GUARD_RE.exec(label);
  if (m) {
    return [m[1]!.trim(), m[2]!];
  }
  return [null, label];
}

function readEdges(line: string, graph: Graph): void {
  const bare = line.replace(STRIP_RE, (_full, id: string) => id);
  if (!bare.includes("-->")) {
    return;
  }
  const parts = bare.split("-->");
  let prev = trailingId(parts[0]!);
  for (const seg of parts.slice(1)) {
    const labelMatch = EDGE_LABEL_RE.exec(seg);
    let label: string;
    let rest: string;
    if (labelMatch) {
      label = labelMatch[1]!;
      rest = seg.slice(labelMatch[0].length);
    } else {
      label = "";
      rest = seg;
    }
    const dst = leadingId(rest);
    if (prev && dst) {
      const [guard, artifactPart] = splitGuard(label);
      const artifacts = artifactPart
        .split(",")
        .map((a) => a.trim())
        .filter((a) => a.length > 0);
      getOrCreate(graph, prev);
      getOrCreate(graph, dst);
      graph.edges.push({ src: prev, dst, artifacts, guard });
    }
    prev = dst;
  }
}

function leadingId(segment: string): string | null {
  const m = LEADING_ID_RE.exec(segment);
  return m ? m[1]! : null;
}

function trailingId(segment: string): string | null {
  const m = TRAILING_ID_RE.exec(segment);
  return m ? m[1]! : null;
}

// Find each loop's stop-check and split its edges into continue/exit.
function deriveLoops(graph: Graph): void {
  graph.loops = [];
  for (const node of graph.nodes.values()) {
    if (node.kind !== "decision") {
      continue;
    }
    const outs = graph.outEdges(node.id);
    // A stop-check sits on a cycle: at least one outgoing edge re-enters it.
    const continueEdges = outs.filter((e) => reaches(graph, e.dst, node.id));
    const exitEdges = outs.filter((e) => !continueEdges.includes(e));
    if (continueEdges.length === 0) {
      continue; // decision node that isn't a loop gate
    }
    graph.loops.push({
      stopCheck: node.id,
      cap: node.cap !== null ? node.cap : 0,
      continueEdge: continueEdges[0]!,
      exitEdge: exitEdges.length > 0 ? exitEdges[0]! : null,
    });
  }
}

export function reaches(graph: Graph, start: string, target: string): boolean {
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === target) {
      return true;
    }
    if (seen.has(cur)) {
      continue;
    }
    seen.add(cur);
    for (const e of graph.outEdges(cur)) {
      stack.push(e.dst);
    }
  }
  return false;
}
