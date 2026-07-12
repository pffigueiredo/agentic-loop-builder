// Live viewer for a loop run — read `.progress.jsonl` and animate progress.
//
// Ported from scripts/view_loop.py. Run in a split pane beside the Claude Code
// terminal: it reads the run folder the driver writes and paints a spinner with
// elapsed time for each currently-running node, the previous node's decision, and
// a terminal summary when the run finishes. The engine records; this viewer only
// reads (it never touches the run).
//
// The design mirrors the engine's pure-core / thin-shell split: `fold` and
// `render` below are deterministic and I/O-free (unit-tested in view.test.ts);
// the poll loop and TTY overwrite in `mainView` are the thin shell. The viewer
// renders from event fields alone and never parses the graph.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defaultRunDir } from "./run.ts";

// Spinner frames the poll loop cycles. Braille reads as a smooth spinner where the
// font has it; the ASCII set is the fallback for a terminal that renders the
// braille as boxes.
export const SPINNER_BRAILLE = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
export const SPINNER_ASCII = "|/-\\";

// --- view state (what fold produces) -----------------------------------------

export interface Running {
  startT: number;
  iter: number | null;
  cap: number | null;
}

export interface Decision {
  node: string;
  verdict: string;
}

export interface Terminal {
  kind: "done" | "failed";
  steps?: number | null; // done
  node?: string | null; // failed (may be null for a structural abort)
  error?: string | null; // failed
}

export interface ViewState {
  running: Map<string, Running>;
  lastDecision: Decision | null;
  terminal: Terminal | null;
}

export interface Event {
  seq?: number;
  phase?: string;
  node?: string | null;
  verdict?: string;
  iter?: number | null;
  cap?: number | null;
  steps?: number | null;
  error?: string | null;
  t?: number;
  [key: string]: unknown;
}

// --- fold: events -> view state ----------------------------------------------

// Collapse the append-only event stream into the current view state.
//
// A node is running iff its latest `start` has no later `end`/`failed`. An `end`
// pairs with that node's latest unpaired start — unambiguous because a node never
// runs concurrently with itself. The most recent `decision` and any terminal
// event are tracked.
export function fold(events: Event[]): ViewState {
  const vs: ViewState = { running: new Map(), lastDecision: null, terminal: null };
  for (const e of events) {
    const phase = e.phase;
    const node = e.node ?? null;
    if (phase === "start") {
      vs.running.set(node as string, {
        startT: e.t as number,
        iter: e.iter ?? null,
        cap: e.cap ?? null,
      });
    } else if (phase === "end") {
      vs.running.delete(node as string);
    } else if (phase === "decision") {
      vs.lastDecision = { node: node as string, verdict: e.verdict ?? "" };
    } else if (phase === "failed") {
      vs.running.delete(node as string);
      vs.terminal = { kind: "failed", node, error: e.error ?? "" };
    } else if (phase === "done") {
      vs.terminal = { kind: "done", steps: e.steps ?? null };
    }
  }
  return vs;
}

// --- render: view state -> lines ---------------------------------------------

// Format elapsed seconds as M:SS (e.g. 80 -> '1:20').
function elapsed(seconds: number): string {
  const total = Math.trunc(seconds);
  const secs = total % 60;
  return `${Math.trunc(total / 60)}:${secs.toString().padStart(2, "0")}`;
}

// Render the view state to display lines.
//
// On a terminal event, return only the summary (R9) — no spinner. Otherwise one
// line per running node (R8): `<frame> <node> [iter i/cap] M:SS`, with the
// `iter` segment omitted when null; plus a trailing decision line
// `<node> → <verdict>` when a decision has been recorded (R7). `frame` is the
// caller-supplied spinner glyph, so this stays pure — no clock, no global state.
export function render(viewState: ViewState, now: number, frame: string): string[] {
  const term = viewState.terminal;
  if (term !== null) {
    if (term.kind === "done") {
      return [`done — ${term.steps} node run(s)`];
    }
    if (term.node) {
      return [`failed at ${term.node}: ${term.error}`];
    }
    return [`failed: ${term.error}`];
  }

  const lines: string[] = [];
  for (const [node, r] of viewState.running) {
    const iterSeg = r.iter !== null ? ` iter ${r.iter}/${r.cap}` : "";
    lines.push(`${frame} ${node}${iterSeg} ${elapsed(now - r.startT)}`);
  }
  if (lines.length === 0) {
    lines.push(`${frame} waiting for a node to start…`);
  }
  if (viewState.lastDecision !== null) {
    const d = viewState.lastDecision;
    lines.push(`${d.node} → ${d.verdict}`);
  }
  return lines;
}

// --- I/O shell: read, resolve, poll, paint -----------------------------------

// Read the whole progress log into events, tolerant of an in-progress writer.
//
// The log is re-read whole each tick (a run is dozens of lines), so a `--fresh`
// truncation needs no offset bookkeeping. A missing file yields no events; a
// trailing partial line — a writer mid-append or a killed process — is skipped
// rather than crashing the viewer.
export function readEvents(logPath: string): Event[] {
  if (!existsSync(logPath)) {
    return [];
  }
  const events: Event[] = [];
  for (const raw of readFileSync(logPath, { encoding: "utf-8" }).split("\n")) {
    const line = raw.trim();
    if (!line) {
      continue;
    }
    try {
      events.push(JSON.parse(line) as Event);
    } catch {
      continue; // a partial trailing line from an in-flight append
    }
  }
  return events;
}

// Resolve the run folder: an explicit --run-dir wins; else derive it from the
// loop path. The loop-path case reuses run.ts's defaultRunDir so there is one
// source of truth for the run-dir convention.
export function resolveRunDir(loop: string | null, runDir: string | null): string {
  if (runDir) {
    return runDir;
  }
  if (loop) {
    return defaultRunDir(loop);
  }
  throw new Error("need a loop path or --run-dir");
}

// Draw `lines`, overwriting the previous block in place on a TTY.
//
// On a TTY, move the cursor up over the previous block and clear each line so the
// spinner animates in one spot. Off a TTY (piped/redirected) there is no cursor
// control, so the caller prints milestones as plain lines instead. Returns the
// number of lines drawn, for the next overwrite.
export function paint(lines: string[], prevCount: number, isTty: boolean): number {
  if (isTty && prevCount) {
    process.stdout.write(`\x1b[${prevCount}A`); // cursor up over the previous block
  }
  for (const line of lines) {
    if (isTty) {
      process.stdout.write("\x1b[2K"); // clear the whole line before repainting
    }
    process.stdout.write(line + "\n");
  }
  if (isTty) {
    // When this block is shorter than the last (a parallel group finishing, or a
    // terminal summary replacing several spinner lines), erase the leftover rows
    // below so no stale line lingers.
    process.stdout.write("\x1b[0J");
  }
  return lines.length;
}

function spinner(isTty: boolean): string {
  // Braille animates smoothly on a modern terminal; fall back to ASCII when
  // output is not a TTY (it won't animate anyway) to keep piped logs clean.
  return isTty ? SPINNER_BRAILLE : SPINNER_ASCII;
}

// Plain milestone lines for off-TTY output: running set, last decision.
function milestones(vs: ViewState): string[] {
  const out: string[] = [];
  for (const node of vs.running.keys()) {
    out.push(`running: ${node}`);
  }
  if (vs.lastDecision !== null) {
    out.push(`${vs.lastDecision.node} → ${vs.lastDecision.verdict}`);
  }
  return out;
}

// Poll the log on a fixed tick, painting until a terminal event; then exit.
//
// Off a TTY, print only milestone changes (new running node, new decision,
// terminal) as plain lines so piped output still shows progress without a cursor.
async function runViewer(logPath: string, intervalS: number, isTty: boolean): Promise<number> {
  const frames = Array.from(spinner(isTty));
  let tick = 0;
  let prevCount = 0;
  const seenMilestones = new Set<string>();
  for (;;) {
    const events = readEvents(logPath);
    const vs = fold(events);
    const frame = frames[tick % frames.length]!;
    const lines = render(vs, Date.now() / 1000, frame);
    if (isTty) {
      prevCount = paint(lines, prevCount, isTty);
    } else {
      for (const ln of milestones(vs)) {
        if (!seenMilestones.has(ln)) {
          seenMilestones.add(ln);
          paint([ln], 0, isTty);
        }
      }
    }
    if (vs.terminal !== null) {
      if (!isTty) {
        // ensure the summary line is emitted off-TTY
        paint(render(vs, Date.now() / 1000, frame), 0, isTty);
      }
      return 0;
    }
    tick += 1;
    await new Promise((r) => setTimeout(r, intervalS * 1000));
  }
}

export async function mainView(argv: string[]): Promise<number> {
  let loop: string | null = null;
  let runDir: string | null = null;
  let interval = 250;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--run-dir") {
      runDir = argv[++i] ?? null;
    } else if (a.startsWith("--run-dir=")) {
      runDir = a.slice("--run-dir=".length);
    } else if (a === "--interval") {
      interval = parseInt(argv[++i] ?? "", 10);
    } else if (a.startsWith("--interval=")) {
      interval = parseInt(a.slice("--interval=".length), 10);
    } else if (loop === null && !a.startsWith("-")) {
      loop = a;
    }
  }
  if (!loop && !runDir) {
    process.stderr.write("usage: view <path/to/loop.md> | --run-dir PATH [--interval MS]\n");
    return 2;
  }
  const runDirPath = resolveRunDir(loop, runDir);
  const logPath = join(runDirPath, ".progress.jsonl");
  const isTty = Boolean(process.stdout.isTTY);
  // The viewer is read-only; stopping it never affects the run.
  process.on("SIGINT", () => process.exit(0));
  return runViewer(logPath, interval / 1000.0, isTty);
}
