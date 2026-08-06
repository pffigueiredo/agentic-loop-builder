import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { parseLoop } from "./graph.ts";
import { compile, mainCompile, print, walk, type Token } from "./compile.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const asset = (name: string): string =>
  readFileSync(resolve(HERE, "..", "assets", name), { encoding: "utf-8" });
const golden = (name: string): string =>
  readFileSync(resolve(HERE, "..", "test", name), { encoding: "utf-8" });
const kinds = (t: Token[]): string[] => t.map((x) => x.k);

describe("walk — tape routing", () => {
  test("loop region sits between loop open/close, then terminal", () => {
    const t = walk(parseLoop(asset("example-loop.md")));
    expect(kinds(t)).toEqual([
      "workflow", "loop", "step", "gate", "step", "/loop", "done", "/workflow",
    ]);
  });

  test("loop token carries max/enter/exit; gate cases target region|exit", () => {
    const t = walk(parseLoop(asset("example-loop.md")));
    const loop = t.find((x) => x.k === "loop") as Extract<Token, { k: "loop" }>;
    expect(loop).toMatchObject({ max: 5, enter: "review", exit: "done" });
    const gate = t.find((x) => x.k === "gate") as Extract<Token, { k: "gate" }>;
    expect(gate.cases).toEqual([
      { guard: "yes", target: "fix" },  // continue: id inside the region
      { guard: "no", target: "done" },  // exit: the loop's declared exit
    ]);
  });

  test("branch is one token consuming nothing; arms are their own steps", () => {
    const t = walk(parseLoop(asset("branch-loop.md")));
    expect(kinds(t)).toEqual([
      "workflow", "branch", "step", "step", "step", "done", "/workflow",
    ]);
    const branch = t.find((x) => x.k === "branch") as Extract<Token, { k: "branch" }>;
    expect(branch.cases).toEqual([
      { guard: "bug", target: "fix" },
      { guard: "feat", target: "design" },
    ]);
  });

  test("parallel set sits between open/close; members carry no target", () => {
    const t = walk(parseLoop(asset("parallel-loop.md")));
    expect(kinds(t)).toEqual([
      "workflow", "parallel", "step", "step", "/parallel", "step", "done", "/workflow",
    ]);
    const para = t.find((x) => x.k === "parallel") as Extract<Token, { k: "parallel" }>;
    expect(para.join).toBe("apply");
    const members = t.filter((x) => x.k === "step").slice(0, 2) as Extract<Token, { k: "step" }>[];
    expect(members.every((m) => m.target === null)).toBe(true);
  });

  test("gate-first (do-while) shape still emits the exit node after /loop", () => {
    const GATE_FIRST = `# g
\`\`\`mermaid
flowchart TD
  gate{"CI green? (stop after 3)"} -->|done: out.md| finish["ship it"]
  gate -->|retry: fix.md| work["fix the build"]
  work -->|log.md| gate
\`\`\`
## Prompts
### gate
read; end CONTINUE or STOP
### work
fix it
### finish
ship
`;
    const t = walk(parseLoop(GATE_FIRST));
    // finish (insertion index 1, between the body nodes) must land AFTER /loop,
    // never inside it — the declaration-order counterexample from the TDD.
    expect(kinds(t)).toEqual([
      "workflow", "loop", "gate", "step", "/loop", "step", "/workflow",
    ]);
  });

  test("a parallel group at the loop enter nests inside <loop>, not instead of it", () => {
    // Regression: `correct` is BOTH the loop enter and a parallel member. When the
    // parallel arm was classified first it returned before the loop arm ran, so no
    // <loop> was emitted at all and the stop-check — excluded from the branch arm
    // for being a stop-check — degraded into a targetless <step>, losing the retry
    // and the exit. Loop is the outer construct, so it must open first.
    const t = walk(parseLoop(asset("parallel-in-loop-loop.md")));
    expect(kinds(t)).toEqual([
      "workflow", "loop", "parallel", "step", "step", "/parallel",
      "step", "gate", "/loop", "done", "/workflow",
    ]);
    const loop = t.find((x) => x.k === "loop") as Extract<Token, { k: "loop" }>;
    expect(loop).toMatchObject({ max: 4, enter: "correct", exit: "done" });
    const gate = t.find((x) => x.k === "gate") as Extract<Token, { k: "gate" }>;
    expect(gate.cases).toEqual([
      { guard: "yes", target: "correct" },
      { guard: "no", target: "done" },
    ]);
  });

  test("a parallel member with no in-edge of its own is still emitted", () => {
    // Regression: region membership comes from reaches(), and nothing routes to
    // `effect` individually — the group is entered as a whole — so it fell outside
    // the region and was dropped from the tape entirely, silently compiling a
    // two-axis review down to one axis. regionOf now closes over parallel groups.
    const t = walk(parseLoop(asset("parallel-in-loop-loop.md")));
    const steps = t.filter((x) => x.k === "step") as Extract<Token, { k: "step" }>[];
    expect(steps.map((s) => s.id)).toEqual(["correct", "effect", "merge"]);
  });

  test("a parallel group mid-region nests too, dropping no member", () => {
    // The other half of the regression: with the group in the MIDDLE of the region
    // rather than at its enter, `b` has no in-edge of its own AND is not the enter,
    // so reaches() left it out of the region and nothing else reached it — it
    // vanished from the tape while the output still looked well-formed.
    const MID = `# m
\`\`\`mermaid
flowchart TD
    start["start"] -->|s.md| a
    subgraph checks [run in parallel]
        a["a"]
        b["b"]
    end
    a -->|a.md| merge["merge"]
    b -->|b.md| merge
    merge -->|m.md| check{"clean? (stop after 4)"}
    check -->|no: m.md| start
    check -->|yes: m.md| done["done"]
\`\`\`
## Prompts
### start
Kick off.
### a
Check axis A.
### b
Check axis B.
### merge
Merge findings.
### check
Clean? End \`yes\` or \`no\`.
`;
    const t = walk(parseLoop(MID));
    expect(kinds(t)).toEqual([
      "workflow", "loop", "step", "parallel", "step", "step", "/parallel",
      "step", "gate", "/loop", "done", "/workflow",
    ]);
    const steps = t.filter((x) => x.k === "step") as Extract<Token, { k: "step" }>[];
    expect(steps.map((s) => s.id)).toEqual(["start", "a", "b", "merge"]);
  });

  test("every non-terminal node is emitted exactly once, on every fixture", () => {
    // The property both regressions violated: one dropped a node, the other left
    // a node unreachable. Cheaper to hold globally than to re-assert per fixture.
    for (const name of [
      "example-loop.md", "parallel-loop.md", "branch-loop.md",
      "session-loop.md", "parallel-in-loop-loop.md",
    ]) {
      const graph = parseLoop(asset(name));
      const ids = walk(graph)
        .filter((x) => x.k === "step" || x.k === "gate" || x.k === "branch")
        .map((x) => (x as { id: string }).id);
      expect(ids.filter((x, i) => ids.indexOf(x) !== i), `${name} re-emits`).toEqual([]);
      const missing = [...graph.nodes.keys()]
        .filter((id) => !graph.isTerminal(id) && !ids.includes(id));
      expect(missing, `${name} drops`).toEqual([]);
    }
  });

  test("artifacts / session / :::shared produce no token", () => {
    const t = walk(parseLoop(asset("parallel-loop.md")));
    // no token kind exists for edges/sessions/shared; nothing to assert beyond
    // the exact tape above — this test documents the no-op intent.
    expect(kinds(t)).not.toContain("edge");
  });
});

describe("print — per-token wording", () => {
  test("step with a target", () => {
    const s = print([{ k: "step", id: "review", target: "check", body: "Do the review." }]);
    expect(s).toBe('<step id="review" target="#check">\nDo the review.\n</step>\n');
  });

  test("step body is copied verbatim (multi-line, backticks untouched)", () => {
    const body = "Run `/skill-review`.\n\nWrite findings to `findings.md`.";
    const s = print([{ k: "step", id: "review", target: null, body }]);
    expect(s).toContain(body);
    expect(s.startsWith('<step id="review">\n')).toBe(true);
  });

  test("gate renders one case per verdict", () => {
    const s = print([{ k: "gate", id: "check", check: "any findings left?",
      cases: [{ guard: "yes", target: "fix" }, { guard: "no", target: "done" }] }]);
    expect(s).toBe(
      '<gate id="check" check="any findings left?">\n' +
      '<case guard="yes" target="#fix"/>\n' +
      '<case guard="no" target="#done"/>\n' +
      "</gate>\n",
    );
  });

  test("parallel join=null omits the attribute", () => {
    expect(print([{ k: "parallel", join: null }])).toContain("<parallel>\n");
    expect(print([{ k: "parallel", join: "apply" }])).toContain('<parallel join="#apply">');
  });

  test("done is childless", () => {
    expect(print([{ k: "done" }])).toBe("<done/>\n");
  });
});

describe("compile — golden byte-fidelity", () => {
  test.each([
    ["example-loop.md", "compile-example.golden"],
    ["parallel-loop.md", "compile-parallel.golden"],
    ["branch-loop.md", "compile-branch.golden"],
    ["parallel-in-loop-loop.md", "compile-parallel-in-loop.golden"],
  ])("%s compiles to its golden", (fixture, expected) => {
    expect(compile(parseLoop(asset(fixture)))).toBe(golden(expected));
  });
});

describe("mainCompile — gate", () => {
  test("valid loop.md exits 0", () => {
    expect(mainCompile([resolve(HERE, "..", "assets", "example-loop.md")])).toBe(0);
  });

  test("usage error exits 2", () => {
    expect(mainCompile([])).toBe(2);
  });

  test("malformed graph exits 1 and emits nothing to stdout", () => {
    const tmp = mkdtempSync(join(tmpdir(), "compile-"));
    try {
      const p = join(tmp, "loop.md");
      writeFileSync(p, "# t\n```mermaid\nflowchart TD\n  a --> b\n```\n"); // no prompts
      expect(mainCompile([p])).toBe(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
