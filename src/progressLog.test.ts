import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ProgressLog } from "./progressLog.ts";

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "plog-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

// Parse every line; fail loudly on any partial/interleaved line.
function read(path: string): Record<string, unknown>[] {
  if (!existsSync(path)) {
    return [];
  }
  const events: Record<string, unknown>[] = [];
  for (const line of readFileSync(path, { encoding: "utf-8" }).split("\n")) {
    if (line.trim()) {
      events.push(JSON.parse(line)); // throws if a line is not one whole object
    }
  }
  return events;
}

describe("TestHappyPath", () => {
  test("start then end appends two well-formed lines", async () => {
    const path = join(tmp, ".progress.jsonl");
    const log = new ProgressLog(path);
    await log.start("a", null, null, null);
    await log.end("a");
    const events = read(path);
    expect(events.map((e) => e.phase)).toEqual(["start", "end"]);
    expect(events.map((e) => e.seq)).toEqual([1, 2]);
    const start = events[0]!;
    for (const field of ["seq", "phase", "node", "group", "iter", "cap", "t"]) {
      expect(field in start).toBe(true);
    }
    expect(start.node).toBe("a");
    expect(typeof start.t).toBe("number");
  });

  test("start carries iter and cap", async () => {
    const path = join(tmp, ".progress.jsonl");
    const log = new ProgressLog(path);
    await log.start("fix", "checks", 3, 5);
    const start = read(path)[0]!;
    expect([start.group, start.iter, start.cap]).toEqual(["checks", 3, 5]);
  });
});

describe("TestConcurrentAppend", () => {
  // The concurrency proof (R4 substrate): 20 concurrent promises — a Promise
  // fan-out replacing Python's threading.Barrier + 20 threads — each append a
  // start+end. All 2N lines must parse individually (no interleave), and the seqs
  // must be unique and contiguous, proving the async mutex serializes appends.
  test("concurrent start+end: unique contiguous seq, no interleave", async () => {
    const n = 20;
    const path = join(tmp, ".progress.jsonl");
    const log = new ProgressLog(path);
    await Promise.all(
      Array.from({ length: n }, async (_v, i) => {
        await log.start(`n${i}`);
        await log.end(`n${i}`);
      }),
    );
    const events = read(path); // throws on any partial/interleaved line
    expect(events.length).toBe(2 * n);
    const seqs = events.map((e) => e.seq as number);
    expect(new Set(seqs).size).toBe(2 * n);
    expect([...seqs].sort((a, b) => a - b)).toEqual(
      Array.from({ length: 2 * n }, (_v, i) => i + 1),
    );
  });
});

describe("TestFreshVsAppend", () => {
  test("fresh truncates existing and resets seq", async () => {
    const path = join(tmp, ".progress.jsonl");
    await new ProgressLog(path).start("old");
    expect(read(path).length).toBe(1);
    const fresh = new ProgressLog(path, true); // should truncate first
    expect(read(path)).toEqual([]);
    await fresh.start("new");
    const events = read(path);
    expect(events.map((e) => e.node)).toEqual(["new"]);
    expect(events[0]!.seq).toBe(1);
  });

  test("append preserves and keeps seq monotonic", async () => {
    const path = join(tmp, ".progress.jsonl");
    const first = new ProgressLog(path);
    await first.start("a");
    await first.end("a"); // seq 1, 2
    const resumed = new ProgressLog(path); // not fresh -> append, seed from max seq
    await resumed.start("b");
    const events = read(path);
    expect(events.map((e) => e.node)).toEqual(["a", "a", "b"]);
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3]);
  });
});

describe("TestEventFields", () => {
  test("decision/failed/done emit declared fields", async () => {
    const path = join(tmp, ".progress.jsonl");
    const log = new ProgressLog(path);
    await log.decision("check", "CONTINUE");
    await log.failed("fix", "node 'fix' did not write output");
    await log.done(7);
    const [decision, failed, done] = read(path);
    expect([decision!.phase, decision!.verdict]).toEqual(["decision", "CONTINUE"]);
    expect([failed!.phase, failed!.node]).toEqual(["failed", "fix"]);
    expect(failed!.error).toContain("did not write");
    expect([done!.phase, done!.steps]).toEqual(["done", 7]);
  });

  test("failed node may be null", async () => {
    const path = join(tmp, ".progress.jsonl");
    const log = new ProgressLog(path);
    await log.failed(null, "parallel group has multiple joins"); // structural abort
    const failed = read(path)[0]!;
    expect(failed.node).toBeNull();
    expect(failed.error).toContain("multiple joins");
  });
});
