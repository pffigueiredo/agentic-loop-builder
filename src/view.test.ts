import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defaultRunDir } from "./run.ts";
import type { Event } from "./view.ts";
import { fold, paint, readEvents, render, resolveRunDir } from "./view.ts";

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "view-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

let seq = 0;

// Build one progress event with an auto-incrementing seq and a stub t.
function ev(phase: string, kw: Partial<Event> = {}): Event {
  seq += 1;
  const { t, ...rest } = kw;
  return { seq, phase, t: t ?? 1000.0 + seq, ...rest };
}

function start(
  node: string,
  t: number,
  iter: number | null = null,
  cap: number | null = null,
  group: string | null = null,
): Event {
  return ev("start", { node, group, iter, cap, t });
}

describe("fold", () => {
  test("start with no end is running", () => {
    const vs = fold([start("a", 100.0)]);
    expect(vs.running.has("a")).toBe(true);
  });

  test("end clears running", () => {
    const vs = fold([start("a", 100.0), ev("end", { node: "a" })]);
    expect(vs.running.has("a")).toBe(false);
  });

  test("relaunch pairing tracks the latest unpaired start", () => {
    const events = [
      start("a", 1.0),
      ev("end", { node: "a" }),
      start("a", 2.0),
      ev("end", { node: "a" }),
      start("a", 3.0),
    ];
    const vs = fold(events);
    expect(vs.running.has("a")).toBe(true);
    expect(vs.running.get("a")!.startT).toBe(3.0);
  });

  test("last decision is the most recent", () => {
    const vs = fold([
      ev("decision", { node: "check", verdict: "CONTINUE" }),
      ev("decision", { node: "check", verdict: "STOP" }),
    ]);
    expect(vs.lastDecision!.node).toBe("check");
    expect(vs.lastDecision!.verdict).toBe("STOP");
  });

  test("done and failed set terminal", () => {
    expect(fold([ev("done", { steps: 4 })]).terminal!.kind).toBe("done");
    expect(fold([ev("failed", { node: "fix", error: "boom" })]).terminal!.kind).toBe("failed");
  });
});

describe("render running", () => {
  test("AE1 single node elapsed", () => {
    const vs = fold([start("review", 100.0)]);
    const lines = render(vs, 180.0, "*"); // 80s elapsed
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("review");
    expect(lines[0]).toContain("1:20");
    expect(lines[0]).toContain("*");
  });

  test("AE3 three running lines", () => {
    const vs = fold([start("a1", 1.0), start("a2", 1.0), start("a3", 1.0)]);
    const running = render(vs, 2.0, "*").filter((ln) =>
      ["a1", "a2", "a3"].some((m) => ln.includes(m)),
    );
    expect(running.length).toBe(3);
  });

  test("AE2 decision line with running", () => {
    const events = [
      start("check", 1.0),
      ev("end", { node: "check" }),
      ev("decision", { node: "check", verdict: "CONTINUE" }),
      start("fix", 2.0),
    ];
    const lines = render(fold(events), 3.0, "*");
    const joined = lines.join("\n");
    expect(joined).toContain("fix");
    expect(joined).toContain("check");
    expect(joined).toContain("CONTINUE");
    expect(lines.some((ln) => ln.includes("check") && ln.includes("CONTINUE"))).toBe(true);
  });

  test("AE4 iter shown against cap", () => {
    expect(
      render(fold([start("fix", 1.0, 3, 5)]), 2.0, "*").some((ln) => ln.includes("iter 3/5")),
    ).toBe(true);
    expect(
      render(fold([start("fix", 1.0, 1, 5)]), 2.0, "*").some((ln) => ln.includes("iter 1/5")),
    ).toBe(true);
  });

  test("AE4 null iter omits segment", () => {
    const lines = render(fold([start("a", 1.0, null, null)]), 2.0, "*");
    expect(lines.join("\n")).not.toContain("iter");
  });
});

describe("render terminal", () => {
  test("AE5 done summary no spinner", () => {
    const lines = render(fold([ev("done", { steps: 8 })]), 1.0, "*");
    const joined = lines.join("\n");
    expect(joined).toContain("8");
    expect(joined).not.toContain("*");
  });

  test("failed with node", () => {
    const lines = render(
      fold([ev("failed", { node: "fix", error: "did not write output.md" })]),
      1.0,
      "*",
    );
    const joined = lines.join("\n");
    expect(joined).toContain("fix");
    expect(joined).toContain("did not write");
    expect(joined).not.toContain("*");
  });

  test("failed null node structural abort", () => {
    const lines = render(
      fold([ev("failed", { node: null, error: "multiple joins" })]),
      1.0,
      "*",
    );
    const joined = lines.join("\n");
    expect(joined).toContain("multiple joins");
    expect(joined).not.toContain("*");
  });

  test("terminal beats stale running", () => {
    const lines = render(fold([start("a", 1.0), ev("done", { steps: 1 })]), 2.0, "*");
    expect(lines.join("\n")).not.toContain("*");
  });
});

describe("readEvents", () => {
  test("missing log is empty", () => {
    expect(readEvents(join(tmp, "nope.jsonl"))).toEqual([]);
  });

  test("trailing partial line skipped", () => {
    const log = join(tmp, ".progress.jsonl");
    writeFileSync(
      log,
      '{"seq": 1, "phase": "start", "node": "a", "t": 1.0}\n' +
        '{"seq": 2, "phase": "end", "node": "a", "t": 2.0}\n' +
        '{"seq": 3, "phase": "sta',
    );
    const events = readEvents(log);
    expect(events.map((e) => e.phase)).toEqual(["start", "end"]);
  });

  test("reads complete log", () => {
    const log = join(tmp, ".progress.jsonl");
    writeFileSync(log, '{"seq": 1, "phase": "done", "steps": 3, "t": 1.0}\n');
    expect(readEvents(log)[0]!.phase).toBe("done");
  });
});

describe("resolveRunDir", () => {
  test("explicit run dir used directly", () => {
    expect(resolveRunDir(null, tmp)).toBe(tmp);
  });

  test("loop path resolves to the default run dir", () => {
    const loop = join(tmp, "my.md");
    writeFileSync(loop, "# x");
    expect(resolveRunDir(loop, null)).toBe(defaultRunDir(loop));
  });
});

describe("paint", () => {
  function capture(lines: string[], prevCount: number, isTty: boolean): { out: string; drawn: number } {
    const writes: string[] = [];
    const spy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk: string | Uint8Array): boolean => {
        writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8"));
        return true;
      });
    try {
      const drawn = paint(lines, prevCount, isTty);
      return { out: writes.join(""), drawn };
    } finally {
      spy.mockRestore();
    }
  }

  test("TTY shrinking block clears leftover rows", () => {
    const { out, drawn } = capture(["done — 1 node run(s)"], 3, true);
    expect(drawn).toBe(1);
    expect(out).toContain("\x1b[3A"); // moved up over the previous 3-line block
    expect(out).toContain("\x1b[0J"); // cleared leftover rows below
  });

  test("off-TTY emits no ANSI", () => {
    const { out } = capture(["running: a"], 2, false);
    expect(out).not.toContain("\x1b[");
  });
});

describe("terminal exit tick", () => {
  test("log ending in done folds terminal", () => {
    const log = join(tmp, ".progress.jsonl");
    writeFileSync(
      log,
      '{"seq": 1, "phase": "start", "node": "a", "iter": null, "cap": null, "t": 1.0}\n' +
        '{"seq": 2, "phase": "end", "node": "a", "t": 2.0}\n' +
        '{"seq": 3, "phase": "done", "steps": 1, "t": 3.0}\n',
    );
    const vs = fold(readEvents(log));
    expect(vs.terminal).not.toBeNull();
    expect(vs.terminal!.kind).toBe("done");
    expect(render(vs, 9.0, "*").join("\n")).not.toContain("*");
  });
});
