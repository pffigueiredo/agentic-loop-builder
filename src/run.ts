// Run a loop.md: walk the graph, one fresh `claude -p` session per node
// (zero-dependency; runs under Bun).
//
// Ported from scripts/run_loop.py (minus parallel-group execution, which lands
// in Phase 3). The driver is deterministic — it parses the graph, walks nodes,
// threads artifacts through a disk run folder, and counts loop iterations against
// the cap. The model runs only inside each node's session; control flow (which
// node next, when to stop a loop) never depends on the model remembering
// anything.
//
// Session spawning goes through an injectable launcher so the walk is testable
// without spending tokens: tests pass a fake launcher; `--dry-run` walks and
// prints the plan without spawning; real runs use the `claude -p` launcher below.
//
// Format: references/loop-format.md.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import type { Edge, Graph, Loop, Node } from "./graph.ts";
import { parseLoop, reaches } from "./graph.ts";
import { ProgressLog } from "./progressLog.ts";

const MAX_PARALLEL = 4;
const GROUP_PREFIX = "GROUP:";
const VERDICT_RE = /\b(continue|stop)\b/gi;
const BRANCH_WORD_RE = /[a-z][\w-]*/g;

export class RunError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunError";
  }
}

export interface LaunchSpec {
  nodeId: string;
  prompt: string;
  runDir: string;
  inputPaths: string[];
  outputPaths: string[];
  resumeSessionId: string | null;
}

export interface LaunchResult {
  resultText: string;
  sessionId: string;
}

// How the engine reaches the model. "multi-session" is a fresh `claude -p` per
// node (today's default); "single-session" is one live process shared across a
// session block (Phase 3). Both flow through the same `Session` seam.
export type SessionMode = "multi-session" | "single-session";

// The engine↔launcher seam: the walk opens a Session, feeds it turns, and closes
// it. A "multi-session" Session takes one turn then closes; a "single-session"
// Session takes N turns across a block.
export interface Session {
  turn(spec: LaunchSpec): Promise<LaunchResult>;
  close(): Promise<void>;
}

export type Launcher = (opts: { mode: SessionMode }) => Session;

interface State {
  cursor: string | null; // node id, "GROUP:<name>", or null (done)
  iters: Record<string, number>; // loop-back count keyed on the stop-check
  sessions: Record<string, string>; // node_id -> session_id (for --resume of shared)
  steps: string[]; // append-only run history
  groups_done: string[]; // set-once; added on an older file that lacks it
}

export interface PlanRow {
  node: string;
  kind: string;
  desc: string | null;
  reads: string[];
  writes: string[];
  session: string;
  group: string | null;
}

export interface RunResult {
  run_dir: string;
  steps?: string[];
  sessions?: Record<string, string>;
  plan?: PlanRow[];
}

export interface RunOpts {
  dryRun?: boolean;
  fresh?: boolean;
}

// --- artifact / node helpers -------------------------------------------------

function edgeArtifacts(edges: Edge[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const edge of edges) {
    for (const art of edge.artifacts) {
      if (!seen.has(art)) {
        seen.add(art);
        out.push(art);
      }
    }
  }
  return out;
}

function existingInputs(graph: Graph, node: Node, runDir: string): string[] {
  return edgeArtifacts(graph.inEdges(node.id))
    .map((a) => join(runDir, a))
    .filter((p) => existsSync(p));
}

// Artifacts the node must create — on its out-edges, not already inputs.
function expectedNewOutputs(graph: Graph, node: Node): string[] {
  const ins = new Set(edgeArtifacts(graph.inEdges(node.id)));
  return edgeArtifacts(graph.outEdges(node.id)).filter((a) => !ins.has(a));
}

function loopFor(graph: Graph, nodeId: string): Loop | null {
  return graph.loops.find((lp) => lp.stopCheck === nodeId) ?? null;
}

// Map each node that sits inside a loop to that Loop. A node is on the loop's
// cycle if the continue edge's target reaches it and it reaches the stop-check —
// the same reachability deriveLoops uses. The viewer shows `iter i/cap` only for
// these nodes; non-members record null iter/cap.
export function loopMembership(graph: Graph): Map<string, Loop> {
  const membership = new Map<string, Loop>();
  for (const lp of graph.loops) {
    const entry = lp.continueEdge.dst;
    for (const nid of graph.nodes.keys()) {
      if (reaches(graph, entry, nid) && reaches(graph, nid, lp.stopCheck)) {
        if (!membership.has(nid)) {
          membership.set(nid, lp);
        }
      }
    }
  }
  return membership;
}

function verdict(text: string): string {
  const found = text.match(VERDICT_RE);
  return found ? found[found.length - 1]!.toUpperCase() : "STOP"; // default STOP — never loop forever
}

function resumeSession(graph: Graph, node: Node, sessions: Record<string, string>): string | null {
  if (!node.shared) {
    return null;
  }
  const preds = graph.inEdges(node.id);
  if (preds.length === 0) {
    return null;
  }
  return sessions[preds[0]!.src] ?? null;
}

function members(graph: Graph, group: string): string[] {
  return graph.groups.get(group) ?? [];
}

// The enclosing `session` block for a plain node id, or null. A node's `group` is
// its innermost subgraph; it names a session block only when that group's kind is
// "session". Mirrors loopFor/maybeGroup: a pure lookup off the graph.
export function sessionBlockOf(graph: Graph, nodeId: string): string | null {
  const node = graph.nodes.get(nodeId);
  if (node === undefined || node.group === null) {
    return null;
  }
  return graph.groupKind.get(node.group) === "session" ? node.group : null;
}

// True when the cursor is a plain node id sitting inside a session block. A
// GROUP:<name> cursor is never inside a session block — parallel and session are
// mutually exclusive (validate rejects a parallel group nested in a session).
export function cursorInsideSession(graph: Graph, cursor: string | null): boolean {
  if (cursor === null || cursor.startsWith(GROUP_PREFIX)) {
    return false;
  }
  return sessionBlockOf(graph, cursor) !== null;
}

// The single node a parallel group fans into (v1 supports exactly one join).
function groupJoin(graph: Graph, memberIds: string[]): string | null {
  const memberSet = new Set(memberIds);
  const dsts = new Set<string>();
  for (const m of memberIds) {
    for (const e of graph.outEdges(m)) {
      if (!memberSet.has(e.dst)) {
        dsts.add(e.dst);
      }
    }
  }
  if (dsts.size > 1) {
    const sorted = [...dsts].sort();
    throw new RunError(
      `parallel group ${JSON.stringify(memberIds)} has multiple joins ${JSON.stringify(sorted)}; v1 supports one`,
    );
  }
  return dsts.size > 0 ? dsts.values().next().value! : null;
}

function entry(graph: Graph): string | null {
  const sources = [...graph.nodes.keys()].filter((nid) => graph.inEdges(nid).length === 0);
  const start = sources.length > 0 ? sources[0]! : (graph.nodes.keys().next().value ?? null);
  if (start === null || start === undefined) {
    return null;
  }
  const group = graph.nodes.get(start)!.group;
  // Only a parallel group becomes a GROUP: cursor; a session block's first node
  // enters as a plain node id (the walk opens the single-session on entry).
  return group && graph.groupKind.get(group) !== "session" ? `${GROUP_PREFIX}${group}` : start;
}

// Return [next cursor, decision verdict]. `verdict` is the decision this node
// made — the loop stop-check's CONTINUE/STOP, or a forward branch's chosen guard
// word — for the walk to record; it is null for plain routing (single edge, group
// entry) so no decision event is emitted.
export function nextNode(
  graph: Graph,
  node: Node,
  resultText: string,
  state: State,
): [string | null, string | null] {
  const loop = loopFor(graph, node.id);
  if (loop !== null) {
    const v = verdict(resultText);
    const count = state.iters[node.id] ?? 0;
    if (v === "CONTINUE" && count < loop.cap) {
      state.iters[node.id] = count + 1;
      return [maybeGroup(graph, loop.continueEdge.dst, state), v];
    }
    const exitDst = loop.exitEdge ? maybeGroup(graph, loop.exitEdge.dst, state) : null;
    return [exitDst, v];
  }
  const outs = graph.outEdges(node.id);
  if (outs.length === 0) {
    return [null, null];
  }
  if (outs.length === 1) {
    return [maybeGroup(graph, outs[0]!.dst, state), null];
  }
  if (node.kind === "decision" && outs.some((e) => e.guard)) {
    return branchNext(graph, outs, resultText, state);
  }
  const groups = new Set(outs.map((e) => graph.nodes.get(e.dst)!.group));
  if (groups.size === 1 && !groups.has(null)) {
    return [maybeGroup(graph, outs[0]!.dst, state), null];
  }
  throw new RunError(
    `node '${node.id}' has ${outs.length} outgoing edges to different targets; ` +
      "multi-way branching is not supported in v1 (only loops, parallel groups, " +
      "and guarded decision branches)",
  );
}

// Route a forward-branching decision node by matching its spoken verdict to an
// out-edge guard. Same fail-safe as the loop stop-check: an unrecognized verdict
// takes a branch that ends the run (a terminal target) if there is one, else the
// first edge. Returns "fallback" when the chosen edge carries no guard.
function branchNext(
  graph: Graph,
  outs: Edge[],
  resultText: string,
  state: State,
): [string | null, string] {
  const guards = new Set(outs.filter((e) => e.guard).map((e) => e.guard!.toLowerCase()));
  const words = resultText.toLowerCase().match(BRANCH_WORD_RE) ?? [];
  const spoken = words.filter((w) => guards.has(w));
  let chosen: Edge[];
  if (spoken.length > 0) {
    const last = spoken[spoken.length - 1]!;
    chosen = outs.filter((e) => e.guard && e.guard.toLowerCase() === last);
  } else {
    const terminals = outs.filter((e) => graph.isTerminal(e.dst));
    chosen = terminals.length > 0 ? terminals : outs.slice(0, 1);
  }
  const first = chosen[0]!;
  const v = first.guard ? first.guard.toLowerCase() : "fallback";
  return [maybeGroup(graph, first.dst, state), v];
}

// Route into a parallel group when the next node belongs to one. A session block
// is deliberately not a GROUP: cursor — its members flow through as plain node
// ids so nextNode routes their forks and loops exactly as today.
function maybeGroup(graph: Graph, nodeId: string | null, state: State): string | null {
  if (nodeId === null) {
    return null;
  }
  const group = graph.nodes.get(nodeId)!.group;
  if (group && graph.groupKind.get(group) !== "session" && !state.groups_done.includes(group)) {
    return `${GROUP_PREFIX}${group}`;
  }
  return nodeId;
}

// --- run-folder state --------------------------------------------------------

export function defaultRunDir(loopPath: string): string {
  const abs = resolve(loopPath);
  return join(dirname(abs), ".loop-builder", parse(abs).name);
}

function statePath(runDir: string): string {
  return join(runDir, ".state.json");
}

function loadState(runDir: string, graph: Graph, fresh: boolean): State {
  const path = statePath(runDir);
  if (!fresh && existsSync(path)) {
    const state = JSON.parse(readFileSync(path, { encoding: "utf-8" })) as State;
    if (state.groups_done === undefined) {
      state.groups_done = [];
    }
    return state;
  }
  return { cursor: entry(graph), iters: {}, sessions: {}, steps: [], groups_done: [] };
}

function saveState(runDir: string, state: State): void {
  writeFileSync(statePath(runDir), JSON.stringify(state, null, 2), { encoding: "utf-8" });
}

// --- launcher ----------------------------------------------------------------

// Augment a node's prompt with run-folder wiring. Shared by both Session modes
// so the two transports can never drift on how a turn is framed.
function buildPrompt(spec: LaunchSpec): string {
  const lines = [spec.prompt, "", `Artifacts for this run live in: ${spec.runDir}.`];
  if (spec.inputPaths.length > 0) {
    lines.push("Read these input files: " + spec.inputPaths.join(", ") + ".");
  }
  if (spec.outputPaths.length > 0) {
    lines.push("Write your output to these file(s): " + spec.outputPaths.join(", ") + ".");
  }
  return lines.join("\n");
}

// Shape the CLI's JSON into the engine's LaunchResult. Shared by both modes.
function toResult(json: { result?: string; session_id?: string }): LaunchResult {
  return { resultText: json.result ?? "", sessionId: json.session_id ?? "" };
}

// A fresh `claude -p` process per turn (today's default). `turn` is the old
// `realLauncher` body verbatim minus the two extracted helpers; `close` is a
// no-op because the process has already exited. Not exercised by unit tests
// (spawns a real CLI).
class OneShotSession implements Session {
  async turn(spec: LaunchSpec): Promise<LaunchResult> {
    const prompt = buildPrompt(spec);
    const cli = process.env.LOOP_BUILDER_CLI ?? "claude";
    const cmd = [cli, "-p", prompt, "--output-format", "json"];
    if (spec.resumeSessionId) {
      cmd.push("--resume", spec.resumeSessionId);
    }
    // Bun.spawn reads the whole stdout stream (no 1 MB maxBuffer cap).
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    const code = await proc.exited;
    if (code !== 0) {
      throw new RunError(`\`${cli} -p\` failed for node '${spec.nodeId}': ${stderr.slice(0, 500)}`);
    }
    let data: { result?: string; session_id?: string };
    try {
      data = JSON.parse(stdout);
    } catch (e) {
      throw new RunError(`node '${spec.nodeId}': could not parse \`${cli} -p\` JSON output: ${e}`);
    }
    return toResult(data);
  }

  async close(): Promise<void> {}
}

// One live `claude` process kept alive across a session block, fed one turn per
// member node. Lazily spawns a persistent `--input-format stream-json` process on
// the first turn, writes one user message per turn, and reads the ndjson stream
// back until this turn's `result` line. `resumeSessionId` is unused here — the
// live process already holds the block's context. Not exercised by unit tests
// (spawns a real CLI), like OneShotSession.
class PersistentSession implements Session {
  static readonly #STDERR_TAIL_MAX = 4096; // keep only the last few KB of stderr for diagnostics

  #proc: Bun.Subprocess<"pipe", "pipe", "pipe"> | null = null;
  #stdout: AsyncIterator<Uint8Array> | null = null;
  #buf = "";
  #stderrTail = ""; // last #STDERR_TAIL_MAX chars, drained concurrently to quote in errors
  readonly #decoder = new TextDecoder();

  async turn(spec: LaunchSpec): Promise<LaunchResult> {
    if (this.#proc === null) {
      const cli = process.env.LOOP_BUILDER_CLI ?? "claude";
      // `--verbose` is required: `claude -p --output-format stream-json` errors
      // out ("requires --verbose") and closes stdout before any result line.
      this.#proc = Bun.spawn(
        [cli, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
        { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
      );
      this.#stdout = this.#proc.stdout[Symbol.asyncIterator]();
      // Drain stderr concurrently: an undrained pipe fills its OS buffer and
      // deadlocks the child (it blocks on the stderr write while we await a
      // stdout line that never comes). Keep the tail so a "stream ended" abort
      // — e.g. the `--verbose` startup error — can quote the actual cause.
      void this.#drainStderr(this.#proc.stderr);
    }
    // Send the node's prompt as one user turn on the live conversation.
    const msg = {
      type: "user",
      message: { role: "user", content: [{ type: "text", text: buildPrompt(spec) }] },
    };
    this.#proc.stdin.write(JSON.stringify(msg) + "\n");
    this.#proc.stdin.flush();
    return toResult(await this.#readResult(spec.nodeId));
  }

  // Read ndjson lines until this turn's terminal `result` message; tolerate a
  // partial trailing line across reads and skip any unparseable line.
  async #readResult(nodeId: string): Promise<{ result?: string; session_id?: string }> {
    for (;;) {
      const nl = this.#buf.indexOf("\n");
      if (nl === -1) {
        const { value, done } = await this.#stdout!.next();
        if (done) {
          const tail = this.#stderrTail.trim();
          const detail = tail ? `: ${tail.slice(-500)}` : "";
          throw new RunError(`node '${nodeId}': \`claude\` stream ended before a result line${detail}`);
        }
        this.#buf += this.#decoder.decode(value, { stream: true });
        continue;
      }
      const line = this.#buf.slice(0, nl).trim();
      this.#buf = this.#buf.slice(nl + 1);
      if (line === "") {
        continue;
      }
      let event: { type?: string; result?: string; session_id?: string };
      try {
        event = JSON.parse(line);
      } catch {
        continue; // not a JSON event line; ignore
      }
      if (event.type === "result") {
        return event;
      }
    }
  }

  // Read stderr to completion, keeping only the last #STDERR_TAIL_MAX chars. Runs
  // detached (no await in turn) purely to keep the pipe from filling; the tail is
  // read only if a turn aborts.
  async #drainStderr(stream: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of stream) {
        this.#stderrTail = (this.#stderrTail + decoder.decode(chunk, { stream: true })).slice(
          -PersistentSession.#STDERR_TAIL_MAX,
        );
      }
    } catch {
      // stream torn down on close; nothing left to drain
    }
  }

  async close(): Promise<void> {
    if (this.#proc === null) {
      return;
    }
    this.#proc.stdin.end(); // no more turns; let the process exit
    await this.#proc.exited;
    this.#stdout = null;
    this.#proc = null;
  }
}

// The real seam: a Session factory keyed on mode. Not exercised by unit tests —
// its two Session classes spawn a real CLI. Tests inject a fake factory.
export const realLauncher: Launcher = ({ mode }) =>
  mode === "single-session" ? new PersistentSession() : new OneShotSession();

// --- plan (dry-run) ----------------------------------------------------------

export function plan(graph: Graph): PlanRow[] {
  const rows: PlanRow[] = [];
  for (const [nid, node] of graph.nodes) {
    if (graph.isTerminal(nid)) {
      rows.push({
        node: nid,
        kind: "terminal",
        desc: node.description,
        reads: [],
        writes: [],
        session: "-",
        group: null,
      });
      continue;
    }
    const block = sessionBlockOf(graph, nid);
    rows.push({
      node: nid,
      kind: node.kind,
      desc: node.description,
      reads: edgeArtifacts(graph.inEdges(nid)),
      writes: expectedNewOutputs(graph, node),
      session: block ? `session:${block}` : node.shared ? "shared" : "fresh",
      group: node.group,
    });
  }
  return rows;
}

function printPlan(graph: Graph, runDir: string): RunResult {
  const rows = plan(graph);
  const out = (s: string): void => {
    process.stdout.write(s + "\n");
  };
  out(`DRY RUN — ${graph.title || "loop"} (no sessions spawned)`);
  out(`run folder: ${runDir}`);
  out(`entry: ${entry(graph)}`);
  for (const r of rows) {
    const reads = r.reads.join(", ") || "-";
    const writes = r.writes.join(", ") || "-";
    const grp = r.group ? ` group:${r.group}` : "";
    const desc = r.desc ? ` — ${r.desc}` : "";
    out(`  - ${r.node} [${r.kind}/${r.session}${grp}]${desc}  reads: ${reads}  writes: ${writes}`);
  }
  for (const lp of graph.loops) {
    const exitDst = lp.exitEdge ? lp.exitEdge.dst : "(none)";
    const contG = lp.continueEdge.guard ? ` [${lp.continueEdge.guard}]` : "";
    const exitG = lp.exitEdge && lp.exitEdge.guard ? ` [${lp.exitEdge.guard}]` : "";
    out(
      `  loop @ ${lp.stopCheck}: continue${contG} -> ${lp.continueEdge.dst}, exit${exitG} -> ${exitDst}, cap ${lp.cap}`,
    );
  }
  const loopGates = new Set(graph.loops.map((lp) => lp.stopCheck));
  for (const [nid, node] of graph.nodes) {
    if (node.kind === "decision" && !loopGates.has(nid)) {
      const branches = graph.outEdges(nid).filter((e) => e.guard);
      if (branches.length > 0) {
        const routes = branches.map((e) => `${e.guard} -> ${e.dst}`).join(", ");
        out(`  branch @ ${nid}: ${routes}`);
      }
    }
  }
  for (const [name, memberIds] of graph.groups) {
    const label = graph.groupKind.get(name) === "session" ? "session block" : "parallel group";
    out(`  ${label} ${name}: ${memberIds.join(", ")}`);
  }
  return { plan: rows, run_dir: runDir };
}

// --- the walk ----------------------------------------------------------------

// Launch one node; verify its declared outputs. Returns [id, session_id, result_text].
// `iter`/`cap` are precomputed by the caller and recorded on the `start` event.
async function runNode(
  graph: Graph,
  node: Node,
  runDir: string,
  session: Session,
  sessions: Record<string, string>,
  recorder: ProgressLog | null,
  iter: number | null,
  cap: number | null,
): Promise<[string, string, string]> {
  const newOutputs = expectedNewOutputs(graph, node);
  const spec: LaunchSpec = {
    nodeId: node.id,
    prompt: node.prompt ?? "",
    runDir,
    inputPaths: existingInputs(graph, node, runDir),
    outputPaths: newOutputs.map((o) => join(runDir, o)),
    resumeSessionId: resumeSession(graph, node, sessions),
  };
  if (recorder !== null) {
    await recorder.start(node.id, node.group, iter, cap); // before the blocking call (R1)
  }
  const result = await session.turn(spec);
  const missing = newOutputs.filter((o) => !existsSync(join(runDir, o)));
  if (missing.length > 0) {
    const list = missing.map((m) => `'${m}'`).join(", ");
    throw new RunError(`node '${node.id}' did not write expected output(s): [${list}]`);
  }
  if (recorder !== null) {
    await recorder.end(node.id); // outputs verified (R2)
  }
  return [node.id, result.sessionId, result.resultText];
}

// Bounded-concurrency Promise.all: `limit` workers each pull the next task, so no
// more than `limit` run at once; results keep task order. The first rejection
// propagates (like Promise.all and Python's `future.result()`); in-flight siblings
// keep running rather than being aborted. Hand-rolled — no p-limit dependency.
//
// Await semantics differ slightly from Python's `ThreadPoolExecutor` context
// manager: there, `shutdown(wait=True)` joins every sibling before the first
// exception surfaces, so `failed` is emitted only after all members finish. Here
// `Promise.all` rejects on the first rejection while siblings are still in flight,
// so a sibling may still emit its `end` after `failed`. Immaterial to correctness —
// the run is being torn down on this path either way — but not exact parity.
function boundedAll<T>(tasks: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < tasks.length) {
      const idx = cursor++;
      results[idx] = await tasks[idx]!();
    }
  };
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, () => worker());
  return Promise.all(workers).then(() => results);
}

// Run a parallel group's members concurrently (bounded); abort if any fails.
// `iters`/`caps` map each member id to its precomputed loop position, passed
// through so each worker records its own start with the right iteration. The
// sessions map is snapshotted for the multi-member case so workers never read it
// mid-mutation.
async function runGroup(
  graph: Graph,
  memberNodes: Node[],
  runDir: string,
  launcher: Launcher,
  sessions: Record<string, string>,
  recorder: ProgressLog | null,
  iters: Record<string, number>,
  caps: Record<string, number>,
): Promise<[string, string, string][]> {
  // Each member runs in its own fresh multi-session — one open/turn/close per
  // member, exactly as today.
  const runMember = async (
    m: Node,
    ss: Record<string, string>,
  ): Promise<[string, string, string]> => {
    const session = launcher({ mode: "multi-session" });
    try {
      return await runNode(graph, m, runDir, session, ss, recorder, iters[m.id] ?? null, caps[m.id] ?? null);
    } finally {
      await session.close();
    }
  };
  if (memberNodes.length === 1) {
    return [await runMember(memberNodes[0]!, sessions)];
  }
  const snapshot = { ...sessions };
  const tasks = memberNodes.map(
    (m) => (): Promise<[string, string, string]> => runMember(m, snapshot),
  );
  return boundedAll(tasks, Math.min(memberNodes.length, MAX_PARALLEL)); // first reject aborts
}

export async function run(
  loopPath: string,
  runDir: string | null = null,
  launcher: Launcher = realLauncher,
  opts: RunOpts = {},
): Promise<RunResult> {
  const graph = parseLoop(readFileSync(loopPath, { encoding: "utf-8" }));
  const dir = runDir ? runDir : defaultRunDir(loopPath);

  if (opts.dryRun) {
    return printPlan(graph, dir);
  }

  const fresh = opts.fresh ?? false;
  mkdirSync(dir, { recursive: true });
  const state = loadState(dir, graph, fresh);

  const recorder = new ProgressLog(join(dir, ".progress.jsonl"), fresh);
  const loopOf = loopMembership(graph);
  // Per-node launch count for the current invocation. `iter` on a start event is a
  // node's own launch count, not state.iters — that counter is keyed on the
  // stop-check and would mislabel continue-edge nodes.
  const launchCounts: Record<string, number> = {};
  let ranAny = false;
  // The node the walk is currently launching, for attributing a `failed` event.
  // null during routing, where an abort is structural rather than one node's fault.
  let currentNode: string | null = null;
  // At most one open single-session while the cursor sits inside a session block.
  // Opened on entry, closed when the cursor leaves the block or the walk ends/aborts.
  let active: { block: string; session: Session } | null = null;

  const position = (nodeId: string): [number | null, number | null] => {
    launchCounts[nodeId] = (launchCounts[nodeId] ?? 0) + 1;
    const lp = loopOf.get(nodeId);
    return lp ? [launchCounts[nodeId]!, lp.cap] : [null, null];
  };

  try {
    while (state.cursor !== null) {
      const cur: string = state.cursor;
      if (cur.startsWith(GROUP_PREFIX)) {
        const name = cur.slice(GROUP_PREFIX.length);
        const memberNodes = members(graph, name).map((m) => graph.nodes.get(m)!);
        const iters: Record<string, number> = {};
        const caps: Record<string, number> = {};
        for (const m of memberNodes) {
          const [it, cp] = position(m.id);
          if (it !== null) {
            iters[m.id] = it;
            caps[m.id] = cp!;
          }
        }
        currentNode = null; // a group abort is structural, not one member's
        ranAny = true;
        for (const [nid, sid] of await runGroup(
          graph,
          memberNodes,
          dir,
          launcher,
          state.sessions,
          recorder,
          iters,
          caps,
        )) {
          state.sessions[nid] = sid;
          state.steps.push(nid);
        }
        if (!state.groups_done.includes(name)) {
          state.groups_done.push(name);
        }
        const join = groupJoin(
          graph,
          memberNodes.map((m) => m.id),
        );
        state.cursor = join ? maybeGroup(graph, join, state) : null;
        saveState(dir, state);
        continue;
      }

      if (graph.isTerminal(cur)) {
        state.cursor = null;
        saveState(dir, state);
        break;
      }

      const node = graph.nodes.get(cur)!;
      const [it, cp] = position(node.id);
      currentNode = node.id;
      ranAny = true;
      // Choose the session for this turn. Close the active block session if the
      // cursor has left its block; open a single-session on entering a block;
      // otherwise a fresh multi-session for this one node.
      const block = sessionBlockOf(graph, node.id);
      if (active && active.block !== block) {
        await active.session.close();
        active = null;
      }
      if (block && !active) {
        active = { block, session: launcher({ mode: "single-session" }) };
      }
      const session = active ? active.session : launcher({ mode: "multi-session" });
      let nid: string, sid: string, text: string;
      try {
        [nid, sid, text] = await runNode(graph, node, dir, session, state.sessions, recorder, it, cp);
      } finally {
        if (!active) {
          await session.close(); // a fresh node is one turn, then closed
        }
      }
      currentNode = null; // node ran cleanly; a routing abort below is structural
      state.sessions[nid] = sid;
      state.steps.push(nid);
      const [nextCursor, v] = nextNode(graph, node, text, state);
      if (v !== null) {
        await recorder.decision(node.id, v);
      }
      state.cursor = nextCursor;
      // Block-atomic checkpoint: while the cursor is still inside a session block,
      // .state.json stays at the block entry so an interrupted block re-runs from
      // its first node. Nodes outside a block checkpoint per-node, as today.
      if (!cursorInsideSession(graph, state.cursor)) {
        saveState(dir, state);
      }
    }
    if (active) {
      await active.session.close(); // walk ended while still inside a block
      active = null;
    }

    if (ranAny) {
      // clean finish; skip a re-invocation of an already-complete run
      await recorder.done(state.steps.length);
    }
  } catch (err) {
    if (active) {
      await active.session.close(); // abort path tears down the live block process
      active = null;
    }
    if (err instanceof RunError) {
      await recorder.failed(currentNode, err.message); // one terminal event for any abort
    }
    throw err;
  }

  return { run_dir: dir, steps: state.steps, sessions: state.sessions };
}

function isSystemError(e: unknown): boolean {
  return e instanceof Error && typeof (e as { code?: unknown }).code === "string";
}

export async function mainRun(argv: string[]): Promise<number> {
  let loopPath: string | undefined;
  let runDir: string | null = null;
  let dryRun = false;
  let fresh = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--dry-run") {
      dryRun = true;
    } else if (a === "--fresh") {
      fresh = true;
    } else if (a === "--run-dir") {
      runDir = argv[++i] ?? null;
    } else if (a.startsWith("--run-dir=")) {
      runDir = a.slice("--run-dir=".length);
    } else if (loopPath === undefined) {
      loopPath = a;
    }
  }
  if (loopPath === undefined) {
    process.stderr.write("usage: run <path/to/loop.md> [--dry-run] [--fresh] [--run-dir PATH]\n");
    return 2;
  }
  try {
    const result = await run(loopPath, runDir, realLauncher, { dryRun, fresh });
    if (!dryRun) {
      process.stdout.write(
        `done — ${result.steps!.length} node run(s); artifacts in ${result.run_dir}\n`,
      );
    }
    return 0;
  } catch (e) {
    if (e instanceof RunError || isSystemError(e)) {
      const msg = e instanceof Error ? e.message : String(e);
      process.stderr.write(`FAIL: ${msg}\n`);
      return 1;
    }
    throw e;
  }
}
