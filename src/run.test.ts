import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { LaunchResult, LaunchSpec, Launcher, Session, SessionMode } from "./run.ts";
import { RunError, cursorInsideSession, run, sessionBlockOf } from "./run.ts";
import { parseLoop } from "./graph.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const EXAMPLE = resolve(HERE, "..", "assets", "example-loop.md");
const exampleText = (): string => readFileSync(EXAMPLE, { encoding: "utf-8" });

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "run-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const SEQ = `# t
\`\`\`mermaid
flowchart TD
    a["A"] -->|x.md| b["B"]
\`\`\`
## Prompts
### a
write x.md
### b
read x.md
`;

const SEQ_SHARED = `# t
\`\`\`mermaid
flowchart TD
    a["A"] -->|x.md| b["B"]:::shared
\`\`\`
## Prompts
### a
write x.md
### b
read x.md
`;

const SEQ3 = `# t
\`\`\`mermaid
flowchart TD
    a["A"] -->|x.md| b["B"]
    b -->|y.md| c["done"]
\`\`\`
## Prompts
### a
write x.md
### b
read x.md; write y.md
`;

const CAP2 = `# cap2
\`\`\`mermaid
flowchart TD
    work["work"] -->|w.md| gate{"again? (stop after 2)"}
    gate -->|w.md| work
    gate --> done["done"]
\`\`\`
## Prompts
### work
do work; write w.md
### gate
read w.md; end CONTINUE or STOP
`;

const BRANCH = `# branch
\`\`\`mermaid
flowchart TD
    start["start"] -->|s.md| gate{"go?"}
    gate -->|yes: s.md| review
    gate -->|yes: s.md| effect
    subgraph pass [in parallel]
        review["review"]
        effect["effect"]
    end
    review -->|r.md| report["report"]
    effect -->|e.md| report
    report -->|rep.md| done["done"]
    gate -->|no: s.md| stopped["stopped"]
\`\`\`
## Prompts
### start
write s.md
### gate
read s.md; end YES or NO
### review
write r.md
### effect
write e.md
### report
write rep.md
`;

// A forward branch whose YES targets a subgraph would need parallel-group
// support (Phase 3). This linear branch keeps YES on a single successor so the
// sequential engine can route it.
const LINEAR_BRANCH = `# branch
\`\`\`mermaid
flowchart TD
    start["start"] -->|s.md| gate{"go?"}
    gate -->|yes: s.md| work["work"]
    work -->|w.md| report["report"]
    report -->|rep.md| done["done"]
    gate -->|no: s.md| stopped["stopped"]
\`\`\`
## Prompts
### start
write s.md
### gate
read s.md; end YES or NO
### work
write w.md
### report
write rep.md
`;

const FALLBACK_BRANCH = `# fallback
\`\`\`mermaid
flowchart TD
    start["start"] -->|s.md| gate{"go?"}
    gate -->|yes: s.md| work["work"]
    gate --> done["done"]
\`\`\`
## Prompts
### start
write s.md
### gate
end YES or NO
### work
write w.md
`;

const PARALLEL_RUN = `# parallel
\`\`\`mermaid
flowchart TD
    subgraph checks [run in parallel]
        lint["lint"]
        types["types"]
    end
    lint -->|lint.md| summarize["summarize"]
    types -->|types.md| summarize
\`\`\`
## Prompts
### lint
run lint; write lint.md
### types
run types; write types.md
### summarize
read lint.md and types.md
`;

const PARALLEL3 = `# parallel3
\`\`\`mermaid
flowchart TD
    subgraph checks [run in parallel]
        a1["a1"]
        a2["a2"]
        a3["a3"]
    end
    a1 -->|a1.md| summ["summ"]
    a2 -->|a2.md| summ
    a3 -->|a3.md| summ
\`\`\`
## Prompts
### a1
write a1.md
### a2
write a2.md
### a3
write a3.md
### summ
read all three
`;

// A parallel group whose members fan out to two distinct joins. groupJoin rejects
// this AFTER the members have run — a structural abort validate does not catch, so
// the emitted \`failed\` event (node: null) is the only completion signal (R9).
const TWO_JOIN = `# twojoin
\`\`\`mermaid
flowchart TD
    subgraph g [in parallel]
        p1["p1"]
        p2["p2"]
    end
    p1 -->|p1.md| j1["j1"]
    p2 -->|p2.md| j2["j2"]
\`\`\`
## Prompts
### p1
write p1.md
### p2
write p2.md
`;

const SESSION_BLOCK = `# t
\`\`\`mermaid
flowchart TD
    subgraph debug [debug]
        symptom["symptom"] -->|s.md| conclusive{"conclusive? (stop after 3)"}
        conclusive -->|no: s.md| symptom
        conclusive -->|yes: s.md| out["done"]
    end
    classDef session fill:#fef3c7,stroke:#f59e0b,stroke-dasharray:4 4;
    class debug session
\`\`\`
## Prompts
### symptom
gather the symptom; write s.md
### conclusive
read s.md; end CONTINUE or STOP
`;

// A session-block loop whose exit edge leaves the block for a plain node, so the
// single-session must close at the block boundary and `report` runs fresh.
const SESSION_THEN_NODE = `# t
\`\`\`mermaid
flowchart TD
    subgraph debug [debug]
        symptom["symptom"] -->|s.md| conclusive{"conclusive? (stop after 3)"}
        conclusive -->|no: s.md| symptom
    end
    conclusive -->|yes: s.md| report["report"]
    report -->|r.md| done["done"]
    classDef session fill:#fef3c7,stroke:#f59e0b,stroke-dasharray:4 4;
    class debug session
\`\`\`
## Prompts
### symptom
gather the symptom; write s.md
### conclusive
read s.md; end CONTINUE or STOP
### report
read s.md; write r.md
`;

// A guarded fork inside a session block: the driver feeds only the chosen branch
// as the next turn on the one live session; the other branch never runs.
const SESSION_FORK = `# t
\`\`\`mermaid
flowchart TD
    subgraph work [work]
        begin["begin"] -->|b.md| gate{"go?"}
        gate -->|yes: b.md| left["left"]
        gate -->|no: b.md| right["right"]
    end
    left -->|l.md| done["done"]
    right -->|r.md| done
    classDef session fill:#fef3c7,stroke:#f59e0b,stroke-dasharray:4 4;
    class work session
\`\`\`
## Prompts
### begin
write b.md
### gate
read b.md; end YES or NO
### left
write l.md
### right
write r.md
`;

class FakeLauncher {
  opens: SessionMode[] = []; // one entry per session opened
  calls: LaunchSpec[] = []; // every turn's spec, across all sessions
  turnSession: number[] = []; // per turn: index (into opens) of the session that took it
  closed = 0; // count of close() calls
  private verdicts: Record<string, string[]>;
  private skip: Set<string>;

  constructor(verdicts: Record<string, string[]> = {}, skipOutputs: string[] = []) {
    this.verdicts = Object.fromEntries(Object.entries(verdicts).map(([k, v]) => [k, [...v]]));
    this.skip = new Set(skipOutputs);
  }

  private takeTurn(spec: LaunchSpec, sessionIdx: number): LaunchResult {
    if (!this.skip.has(spec.nodeId)) {
      for (const p of spec.outputPaths) {
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, `from ${spec.nodeId}`);
      }
    }
    this.calls.push(spec);
    this.turnSession.push(sessionIdx);
    const n = this.calls.length;
    const queue = this.verdicts[spec.nodeId];
    const text = queue && queue.length > 0 ? queue.shift()! : "";
    return { resultText: text, sessionId: `sid-${spec.nodeId}-${n}` };
  }

  launcher: Launcher = ({ mode }: { mode: SessionMode }): Session => {
    const sessionIdx = this.opens.length;
    this.opens.push(mode);
    return {
      turn: async (spec: LaunchSpec): Promise<LaunchResult> => this.takeTurn(spec, sessionIdx),
      close: async (): Promise<void> => {
        this.closed++;
      },
    };
  };

  // The session index each of a node's turns ran on (one entry per turn).
  sessionsFor(nodeId: string): number[] {
    return this.calls.map((c, i) => [c, i] as const).filter(([c]) => c.nodeId === nodeId).map(([, i]) => this.turnSession[i]!);
  }

  ids(): string[] {
    return this.calls.map((c) => c.nodeId);
  }

  specFor(nodeId: string): LaunchSpec {
    return this.calls.find((c) => c.nodeId === nodeId)!;
  }
}

function writeLoop(text: string, name = "loop.md"): string {
  const p = join(tmp, name);
  writeFileSync(p, text);
  return p;
}

function progress(runDir: string): Record<string, unknown>[] {
  const log = join(runDir, ".progress.jsonl");
  if (!existsSync(log)) {
    return [];
  }
  return readFileSync(log, { encoding: "utf-8" })
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

describe("TestU4Core", () => {
  test("dry run spawns nothing", async () => {
    const explode: Launcher = () => {
      throw new Error("dry-run must not spawn");
    };
    const result = await run(EXAMPLE, null, explode, { dryRun: true });
    const nodes = result.plan!.map((r) => r.node);
    expect(new Set(nodes)).toEqual(new Set(["review", "check", "fix", "done"]));
    const review = result.plan!.find((r) => r.node === "review")!;
    expect(review.writes).toEqual(["findings.md"]);
  });

  test("sequence threads artifact", async () => {
    const loop = writeLoop(SEQ);
    const fake = new FakeLauncher();
    await run(loop, join(tmp, "run"), fake.launcher, { fresh: true });
    expect(fake.ids()).toEqual(["a", "b"]);
    const bInputs = fake.specFor("b").inputPaths.map((p) => basename(p));
    expect(bInputs).toContain("x.md");
    // one multi-session open + close per node (behavior-identical proof)
    expect(fake.opens.every((m) => m === "multi-session")).toBe(true);
    expect(fake.closed).toBe(fake.ids().length);
  });

  test("shared resumes predecessor", async () => {
    const loop = writeLoop(SEQ_SHARED);
    const fake = new FakeLauncher();
    await run(loop, join(tmp, "run"), fake.launcher, { fresh: true });
    expect(fake.specFor("b").resumeSessionId).toBe("sid-a-1");
    expect(fake.specFor("a").resumeSessionId).toBeNull();
  });

  test("resume from saved cursor", async () => {
    const loop = writeLoop(SEQ3);
    const runDir = join(tmp, "run");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "x.md"), "a already ran");
    writeFileSync(
      join(runDir, ".state.json"),
      JSON.stringify({ cursor: "b", iters: {}, sessions: { a: "sid-a-1" }, steps: ["a"] }),
    );
    const fake = new FakeLauncher();
    await run(loop, runDir, fake.launcher); // not fresh -> resume
    expect(fake.ids()).toEqual(["b"]); // a was skipped
  });

  test("missing output aborts", async () => {
    const loop = writeLoop(SEQ);
    const fake = new FakeLauncher({}, ["a"]);
    await expect(run(loop, join(tmp, "run"), fake.launcher, { fresh: true })).rejects.toBeInstanceOf(
      RunError,
    );
  });
});

describe("TestU5Loops", () => {
  test("loop converges on stop", async () => {
    const loop = writeLoop(exampleText());
    const fake = new FakeLauncher({ check: ["CONTINUE", "CONTINUE", "STOP"] });
    const result = await run(loop, join(tmp, "run"), fake.launcher, { fresh: true });
    const ids = fake.ids();
    expect(ids.filter((i) => i === "fix").length).toBe(2);
    expect(ids.filter((i) => i === "review").length).toBe(3);
    expect(ids.filter((i) => i === "check").length).toBe(3);
    expect(result.run_dir).toBeTruthy();
  });

  test("cap halts runaway loop", async () => {
    const loop = writeLoop(CAP2);
    const fake = new FakeLauncher({ gate: Array(10).fill("CONTINUE") });
    await run(loop, join(tmp, "run"), fake.launcher, { fresh: true });
    const ids = fake.ids();
    expect(ids.filter((i) => i === "work").length).toBe(3); // initial + cap(2) loop-backs
    expect(ids.filter((i) => i === "gate").length).toBe(3);
  });
});

describe("TestForwardBranch", () => {
  async function runBranch(verdict: string | null): Promise<string[]> {
    const loop = writeLoop(LINEAR_BRANCH);
    const fake = new FakeLauncher(verdict !== null ? { gate: [verdict] } : {});
    await run(loop, join(tmp, "run"), fake.launcher, { fresh: true });
    return fake.ids();
  }

  test("yes runs the work branch", async () => {
    const ids = await runBranch("YES");
    expect(new Set(ids)).toEqual(new Set(["start", "gate", "work", "report"]));
    expect(ids[ids.length - 1]).toBe("report");
  });

  test("no stops before the work", async () => {
    const ids = await runBranch("NO");
    expect(ids).toEqual(["start", "gate"]); // stops at the terminal
  });

  test("unrecognized verdict fails safe to terminal", async () => {
    const ids = await runBranch("maybe?");
    expect(ids).not.toContain("work"); // fail-safe takes the run-ending branch
  });
});

describe("TestU6Parallel", () => {
  test("parallel then join", async () => {
    const loop = writeLoop(PARALLEL_RUN);
    const fake = new FakeLauncher();
    await run(loop, join(tmp, "run"), fake.launcher, { fresh: true });
    const ids = fake.ids();
    expect(new Set(ids)).toEqual(new Set(["lint", "types", "summarize"]));
    expect(ids[ids.length - 1]).toBe("summarize"); // join runs after the whole group
    const sumInputs = fake
      .specFor("summarize")
      .inputPaths.map((p) => basename(p))
      .sort();
    expect(sumInputs).toEqual(["lint.md", "types.md"]);
    // parallel members + the join are each a fresh multi-session; no single-session
    expect(fake.opens.every((m) => m === "multi-session")).toBe(true);
    expect(fake.closed).toBe(fake.ids().length);
  });
});

describe("TestProgressEvents", () => {
  test("start written before blocking call (R1)", async () => {
    const loop = writeLoop(SEQ);
    const runDir = join(tmp, "run");
    const phasesAtCall: Record<string, string[]> = {};
    const fake = new FakeLauncher();
    const probe: Launcher = (opts) => {
      const inner = fake.launcher(opts);
      return {
        turn: async (spec) => {
          const log = join(spec.runDir, ".progress.jsonl");
          const phases: string[] = [];
          if (existsSync(log)) {
            for (const line of readFileSync(log, { encoding: "utf-8" }).split("\n")) {
              if (line.trim()) {
                const e = JSON.parse(line);
                if (e.node === spec.nodeId) {
                  phases.push(e.phase);
                }
              }
            }
          }
          phasesAtCall[spec.nodeId] = phases;
          return inner.turn(spec);
        },
        close: inner.close,
      };
    };
    await run(loop, runDir, probe, { fresh: true });
    expect(phasesAtCall.a).toEqual(["start"]); // own start on disk, end not yet
    const aPhases = progress(runDir)
      .filter((e) => e.node === "a")
      .map((e) => e.phase);
    expect(aPhases.slice(0, 2)).toEqual(["start", "end"]);
  });

  test("each node has one end after its start (R2)", async () => {
    const loop = writeLoop(SEQ);
    const runDir = join(tmp, "run");
    await run(loop, runDir, new FakeLauncher().launcher, { fresh: true });
    const events = progress(runDir);
    for (const node of ["a", "b"]) {
      const phases = events.filter((e) => e.node === node).map((e) => e.phase);
      expect(phases).toEqual(["start", "end"]);
    }
  });

  test("loop records verdicts in order (R3)", async () => {
    const loop = writeLoop(exampleText());
    const runDir = join(tmp, "run");
    const fake = new FakeLauncher({ check: ["CONTINUE", "CONTINUE", "STOP"] });
    await run(loop, runDir, fake.launcher, { fresh: true });
    const verdicts = progress(runDir)
      .filter((e) => e.phase === "decision" && e.node === "check")
      .map((e) => e.verdict);
    expect(verdicts).toEqual(["CONTINUE", "CONTINUE", "STOP"]);
  });

  test("forward branch records chosen guard (R3)", async () => {
    for (const [verdict, expected] of [
      ["YES", "yes"],
      ["NO", "no"],
    ] as const) {
      const subdir = mkdtempSync(join(tmp, "b-"));
      const loop = join(subdir, "loop.md");
      writeFileSync(loop, LINEAR_BRANCH);
      const runDir = join(subdir, "run");
      const fake = new FakeLauncher({ gate: [verdict] });
      await run(loop, runDir, fake.launcher, { fresh: true });
      const decisions = progress(runDir)
        .filter((e) => e.phase === "decision" && e.node === "gate")
        .map((e) => e.verdict);
      expect(decisions).toEqual([expected]);
    }
  });

  test("forward branch fallback sentinel (R3 fail-safe)", async () => {
    const loop = writeLoop(FALLBACK_BRANCH);
    const runDir = join(tmp, "run");
    const fake = new FakeLauncher({ gate: ["maybe?"] });
    await run(loop, runDir, fake.launcher, { fresh: true });
    const decisions = progress(runDir)
      .filter((e) => e.phase === "decision" && e.node === "gate")
      .map((e) => e.verdict);
    expect(decisions).toEqual(["fallback"]);
  });

  test("loop node iter counts per node (AE4)", async () => {
    const loop = writeLoop(exampleText());
    const runDir = join(tmp, "run");
    const fake = new FakeLauncher({ check: ["CONTINUE", "CONTINUE", "STOP"] });
    await run(loop, runDir, fake.launcher, { fresh: true });
    const events = progress(runDir);
    const fixStarts = events.filter((e) => e.phase === "start" && e.node === "fix");
    expect(fixStarts.map((e) => e.iter)).toEqual([1, 2]);
    expect(fixStarts.map((e) => e.cap)).toEqual([5, 5]);
    const loopIters = events
      .filter((e) => e.phase === "start" && e.iter !== null)
      .map((e) => e.iter as number);
    expect(loopIters.every((i) => i <= 5)).toBe(true);
  });

  test("non-loop node has null iter (AE4)", async () => {
    const loop = writeLoop(SEQ);
    const runDir = join(tmp, "run");
    await run(loop, runDir, new FakeLauncher().launcher, { fresh: true });
    const starts = progress(runDir).filter((e) => e.phase === "start");
    expect(starts.every((e) => e.iter === null && e.cap === null)).toBe(true);
  });

  test("parallel group records each member (AE3/R4)", async () => {
    const loop = writeLoop(PARALLEL3);
    const runDir = join(tmp, "run");
    await run(loop, runDir, new FakeLauncher().launcher, { fresh: true });
    const events = progress(runDir);
    for (const member of ["a1", "a2", "a3"]) {
      const phases = events.filter((e) => e.node === member).map((e) => e.phase);
      expect(phases).toEqual(["start", "end"]); // one start + one end each
    }
    const starts = events
      .filter((e) => e.phase === "start")
      .map((e) => e.node as string)
      .filter((s) => s.startsWith("a"))
      .sort();
    expect(starts).toEqual(["a1", "a2", "a3"]);
  });

  test("structural abort emits failed with null node (R9)", async () => {
    const loop = writeLoop(TWO_JOIN);
    const runDir = join(tmp, "run");
    await expect(run(loop, runDir, new FakeLauncher().launcher, { fresh: true })).rejects.toBeInstanceOf(
      RunError,
    );
    const events = progress(runDir);
    // Members ran, then the multi-join aborted: a terminal event must exist so a
    // viewer does not spin forever.
    const starts = events
      .filter((e) => e.phase === "start")
      .map((e) => e.node as string)
      .sort();
    expect(starts).toEqual(["p1", "p2"]);
    const failed = events.filter((e) => e.phase === "failed");
    expect(failed.length).toBe(1);
    expect(failed[0]!.node).toBeNull(); // structural abort: not attributable to one node
  });

  test("node failure emits failed naming node (R9)", async () => {
    const loop = writeLoop(SEQ);
    const runDir = join(tmp, "run");
    const fake = new FakeLauncher({}, ["a"]); // a writes nothing -> RunError
    await expect(run(loop, runDir, fake.launcher, { fresh: true })).rejects.toBeInstanceOf(RunError);
    const events = progress(runDir);
    const failed = events.filter((e) => e.phase === "failed");
    expect(failed.length).toBe(1);
    expect(failed[0]!.node === "a" || String(failed[0]!.error).includes("a")).toBe(true);
    expect(events.filter((e) => e.phase === "done").length).toBe(0);
  });

  test("done emitted once and not on reinvocation (R9)", async () => {
    const loop = writeLoop(SEQ);
    const runDir = join(tmp, "run");
    await run(loop, runDir, new FakeLauncher().launcher, { fresh: true });
    let done = progress(runDir).filter((e) => e.phase === "done");
    expect(done.length).toBe(1);
    expect(done[0]!.steps).toBe(2); // a, b
    await run(loop, runDir, new FakeLauncher().launcher); // re-invoke complete run, not fresh
    done = progress(runDir).filter((e) => e.phase === "done");
    expect(done.length).toBe(1);
  });

  test("fresh truncates progress log (R5)", async () => {
    const loop = writeLoop(SEQ);
    const runDir = join(tmp, "run");
    await run(loop, runDir, new FakeLauncher().launcher, { fresh: true });
    const first = progress(runDir).length;
    await run(loop, runDir, new FakeLauncher().launcher, { fresh: true }); // start over
    expect(progress(runDir).length).toBe(first); // not doubled
  });

  test("dry run writes no progress log (R5)", async () => {
    const loop = writeLoop(exampleText());
    const runDir = join(tmp, "run");
    await run(loop, runDir, new FakeLauncher().launcher, { dryRun: true });
    expect(existsSync(join(runDir, ".progress.jsonl"))).toBe(false);
  });
});

// BRANCH's YES fans into a parallel subgraph (review + effect) that joins at
// report — a forward branch feeding a parallel group, now supported in Phase 3.
describe("TestSessionBlockStatic", () => {
  test("sessionBlockOf returns the enclosing session block", () => {
    const g = parseLoop(SESSION_BLOCK);
    expect(sessionBlockOf(g, "symptom")).toBe("debug");
    expect(sessionBlockOf(g, "conclusive")).toBe("debug");
    // `out` is the terminal outside the session block's execution
    expect(sessionBlockOf(g, "out")).toBe("debug"); // declared inside the subgraph
  });

  test("sessionBlockOf is null outside any session block", () => {
    const g = parseLoop(SEQ);
    expect(sessionBlockOf(g, "a")).toBeNull();
    expect(sessionBlockOf(g, "b")).toBeNull();
  });

  test("parallel group members are not session blocks", () => {
    const g = parseLoop(PARALLEL_RUN);
    expect(sessionBlockOf(g, "lint")).toBeNull();
    expect(sessionBlockOf(g, "types")).toBeNull();
  });

  test("cursorInsideSession true for a block member, false for GROUP/null", () => {
    const g = parseLoop(SESSION_BLOCK);
    expect(cursorInsideSession(g, "symptom")).toBe(true);
    expect(cursorInsideSession(g, null)).toBe(false);
    expect(cursorInsideSession(g, "GROUP:debug")).toBe(false);
    const seq = parseLoop(SEQ);
    expect(cursorInsideSession(seq, "a")).toBe(false);
  });

  test("dry-run shows session:<name> for block members", async () => {
    const loop = writeLoop(SESSION_BLOCK);
    const result = await run(loop, join(tmp, "run"), new FakeLauncher().launcher, {
      dryRun: true,
    });
    const rows = result.plan!;
    expect(rows.find((r) => r.node === "symptom")!.session).toBe("session:debug");
    expect(rows.find((r) => r.node === "conclusive")!.session).toBe("session:debug");
  });
});

describe("TestSessionBlockRun", () => {
  test("block runs as ONE single-session across every turn", async () => {
    const loop = writeLoop(SESSION_BLOCK);
    const fake = new FakeLauncher({ conclusive: ["CONTINUE", "CONTINUE", "STOP"] });
    await run(loop, join(tmp, "run"), fake.launcher, { fresh: true });
    // exactly one single-session opened, and no fresh multi-session anywhere
    expect(fake.opens.filter((m) => m === "single-session").length).toBe(1);
    expect(fake.opens.includes("multi-session")).toBe(false);
    // every member turn ran on that one session (index 0)
    expect(fake.sessionsFor("symptom").every((i) => i === 0)).toBe(true);
    expect(fake.sessionsFor("conclusive").every((i) => i === 0)).toBe(true);
    // one close for the whole block, at the walk's end
    expect(fake.closed).toBe(1);
  });

  test("loop inside a block re-feeds turns, capped", async () => {
    const loop = writeLoop(SESSION_BLOCK); // cap 3
    const fake = new FakeLauncher({ conclusive: Array(10).fill("CONTINUE") });
    await run(loop, join(tmp, "run"), fake.launcher, { fresh: true });
    const ids = fake.ids();
    // initial + cap(3) loop-backs, all as turns of the same session
    expect(ids.filter((i) => i === "symptom").length).toBe(4);
    expect(ids.filter((i) => i === "conclusive").length).toBe(4);
    expect(fake.opens.filter((m) => m === "single-session").length).toBe(1);
    expect(fake.sessionsFor("symptom").every((i) => i === 0)).toBe(true);
  });

  test("block closes when the cursor leaves it (loop exit to a fresh node)", async () => {
    const loop = writeLoop(SESSION_THEN_NODE);
    const fake = new FakeLauncher({ conclusive: ["STOP"] });
    await run(loop, join(tmp, "run"), fake.launcher, { fresh: true });
    // first session is the block's single-session; report runs on a later fresh one
    expect(fake.opens[0]).toBe("single-session");
    expect(fake.sessionsFor("symptom").every((i) => i === 0)).toBe(true);
    expect(fake.sessionsFor("conclusive").every((i) => i === 0)).toBe(true);
    expect(fake.opens[1]).toBe("multi-session");
    expect(fake.sessionsFor("report")).toEqual([1]);
    // block session closed at the boundary + the fresh report session closed after it
    expect(fake.closed).toBe(2);
  });

  test("fork inside a block feeds only the chosen branch as the next turn", async () => {
    const loop = writeLoop(SESSION_FORK);
    const fake = new FakeLauncher({ gate: ["YES"] });
    await run(loop, join(tmp, "run"), fake.launcher, { fresh: true });
    const ids = fake.ids();
    expect(ids).toEqual(["begin", "gate", "left"]); // only the yes branch ran
    expect(ids).not.toContain("right");
    // all three turns rode the one live session
    expect(fake.opens.filter((m) => m === "single-session").length).toBe(1);
    expect(fake.opens.includes("multi-session")).toBe(false);
    expect(fake.turnSession.every((i) => i === 0)).toBe(true);
    expect(fake.closed).toBe(1);
  });

  test("interrupted block re-runs from its first node", async () => {
    const loop = writeLoop(SESSION_FORK);
    const runDir = join(tmp, "run");
    // `begin` fails to write b.md, aborting mid-block before any boundary checkpoint
    const crash = new FakeLauncher({ gate: ["YES"] }, ["begin"]);
    await expect(run(loop, runDir, crash.launcher, { fresh: true })).rejects.toBeInstanceOf(RunError);
    // block-atomic: nothing was checkpointed while the cursor sat inside the block
    expect(existsSync(join(runDir, ".state.json"))).toBe(false);
    // resume (not fresh) re-runs the block from its entry
    const resume = new FakeLauncher({ gate: ["YES"] });
    await run(loop, runDir, resume.launcher);
    expect(resume.ids()[0]).toBe("begin");
  });
});

describe("TestForwardBranchIntoGroup", () => {
  test("yes runs the review group then the join", async () => {
    const loop = writeLoop(BRANCH);
    const fake = new FakeLauncher({ gate: ["YES"] });
    await run(loop, join(tmp, "run"), fake.launcher, { fresh: true });
    const ids = fake.ids();
    expect(new Set(ids)).toEqual(new Set(["start", "gate", "review", "effect", "report"]));
    expect(ids[ids.length - 1]).toBe("report"); // join runs after the group
  });
});
