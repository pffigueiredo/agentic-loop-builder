// Append-only progress event log for a loop run (zero-dependency; runs under Bun).
//
// Ported from scripts/progress_log.py. The run driver records what it is doing —
// which node started, when it ended, what a decision node decided — as one JSON
// object per line in `.progress.jsonl` inside the run folder, alongside the
// unchanged `.state.json` control state. A separate viewer reads this log to
// animate live progress; the two processes share only the file.
//
// The log is a stream of *events*, not a snapshot: "currently running" is a
// `start` with no later `end`/`failed`. Every event carries a monotonic `seq`
// and `t` (epoch seconds). `seq` is seeded from the highest `seq` already in the
// file so it stays monotonic across a resume; `fresh` truncates the log.
//
// Python used a `threading.Lock` because parallel-group members run in real OS
// threads. Here the parallel members are Promises on one JS thread, so appends
// cannot interleave at the JS level — but two `emit` calls can still be in flight
// across `await` points. An async mutex (a promise chain) serializes them so the
// "one complete line per write, monotonic seq" contract holds.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export class ProgressLog {
  readonly path: string;
  private seq: number;
  private tail: Promise<void> = Promise.resolve();

  constructor(path: string, fresh = false) {
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });
    if (fresh) {
      writeFileSync(this.path, "", { encoding: "utf-8" }); // drop a prior run's log
      this.seq = 0;
    } else {
      this.seq = maxSeq(this.path); // keep seq monotonic across a resume
    }
  }

  // Record that `node` launched — written before the blocking call (R1).
  start(
    node: string,
    group: string | null = null,
    iter: number | null = null,
    cap: number | null = null,
  ): Promise<void> {
    return this.emit({ phase: "start", node, group, iter, cap });
  }

  // Record that `node`'s session completed and its outputs verified (R2).
  end(node: string): Promise<void> {
    return this.emit({ phase: "end", node });
  }

  // Record a decision node's verdict — CONTINUE/STOP or a branch guard (R3).
  decision(node: string, verdict: string): Promise<void> {
    return this.emit({ phase: "decision", node, verdict });
  }

  // Record a run-aborting error; `node` is the culprit when attributable.
  failed(node: string | null, error: string): Promise<void> {
    return this.emit({ phase: "failed", node, error });
  }

  // Record clean completion after a walk that ran at least one node.
  done(steps: number): Promise<void> {
    return this.emit({ phase: "done", steps });
  }

  private emit(event: Record<string, unknown>): Promise<void> {
    this.tail = this.tail.then(() => {
      const record = { seq: ++this.seq, ...event, t: Date.now() / 1000 };
      // Append per line so a reader in another process sees each complete event;
      // the promise chain serializes appends across concurrent group members.
      appendFileSync(this.path, JSON.stringify(record) + "\n", { encoding: "utf-8" });
    });
    return this.tail;
  }
}

// Highest `seq` already recorded, so a resumed run keeps `seq` monotonic.
function maxSeq(path: string): number {
  if (!existsSync(path)) {
    return 0;
  }
  let highest = 0;
  for (const raw of readFileSync(path, { encoding: "utf-8" }).split("\n")) {
    const line = raw.trim();
    if (!line) {
      continue;
    }
    let seq: unknown;
    try {
      seq = (JSON.parse(line) as { seq?: unknown }).seq;
    } catch {
      continue; // tolerate a partial trailing line from a killed run
    }
    if (typeof seq === "number" && Number.isInteger(seq) && seq > highest) {
      highest = seq;
    }
  }
  return highest;
}
