import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { parseLoop } from "./graph.ts";
import { walk, type Token } from "./compile.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const asset = (name: string): string =>
  readFileSync(resolve(HERE, "..", "assets", name), { encoding: "utf-8" });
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

  test("artifacts / session / :::shared produce no token", () => {
    const t = walk(parseLoop(asset("parallel-loop.md")));
    // no token kind exists for edges/sessions/shared; nothing to assert beyond
    // the exact tape above — this test documents the no-op intent.
    expect(kinds(t)).not.toContain("edge");
  });
});
