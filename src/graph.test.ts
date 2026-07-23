import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { LoopParseError, countMermaidBlocks, parseLoop } from "./graph.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const EXAMPLE = resolve(HERE, "..", "assets", "example-loop.md");
const exampleText = (): string => readFileSync(EXAMPLE, { encoding: "utf-8" });

const SEQUENCE = `# t
\`\`\`mermaid
flowchart TD
    a["A"] -->|x.md| b["B"]
\`\`\`
## Prompts
### a
do a; write x.md
### b
read x.md
`;

const DECISION = `# t
\`\`\`mermaid
flowchart TD
    s["S"] -->|y.md| c{"ok? (stop after 3)"}
    c -->|y.md| s
    c --> done["done"]
\`\`\`
## Prompts
### s
do s
### c
read y.md; end with CONTINUE or STOP
`;

const PARALLEL = `# t
\`\`\`mermaid
flowchart TD
    subgraph checks [run in parallel]
        lint["lint"]
        types["types"]
    end
    lint -->|lint.md| sum["summarize"]
    types -->|types.md| sum
\`\`\`
## Prompts
### lint
run lint
### types
run types
### sum
read lint.md and types.md
`;

const SHARED = `# t
\`\`\`mermaid
flowchart TD
    a["A"] -->|x.md| b["B"]:::shared
\`\`\`
## Prompts
### a
do a
### b
do b
`;

const DESCRIBED = `# t
\`\`\`mermaid
flowchart TD
    a["Alpha<br/><i><font color='#888'>does the alpha thing</font></i>"] -->|x.md| b["B"]
    b -->|y.md| c{"ok? (stop after 2)<br/><i>gate the loop</i>"}
    c -->|y.md| b
    c --> done["done"]
\`\`\`
## Prompts
### a
do alpha
### b
do b
### c
read y.md; CONTINUE or STOP
`;

const GUARDED = `# t
\`\`\`mermaid
flowchart TD
    s["S"] -->|y.md| c{"ok? (stop after 2)"}
    c -->|yes: y.md| s
    c -->|no: y.md| done["done"]
\`\`\`
## Prompts
### s
do s
### c
read y.md; CONTINUE or STOP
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

describe("TestSessionBlock", () => {
  test("class X session sets group kind", () => {
    const g = parseLoop(SESSION_BLOCK);
    expect(g.groupKind.get("debug")).toBe("session");
  });

  test("plain subgraph stays parallel", () => {
    const g = parseLoop(PARALLEL);
    expect(g.groupKind.get("checks")).toBe("parallel");
  });

  test("loop inside a session block still derives", () => {
    const g = parseLoop(SESSION_BLOCK);
    expect(g.loops.length).toBe(1);
    const loop = g.loops[0]!;
    expect(loop.stopCheck).toBe("conclusive");
    expect(loop.cap).toBe(3);
    expect(loop.continueEdge.dst).toBe("symptom");
    expect(loop.exitEdge!.dst).toBe("out");
  });

  test("members still assigned to the group", () => {
    const g = parseLoop(SESSION_BLOCK);
    expect(g.nodes.get("symptom")!.group).toBe("debug");
    expect(g.nodes.get("conclusive")!.group).toBe("debug");
  });
});

describe("TestSequence", () => {
  test("nodes and edge artifact", () => {
    const g = parseLoop(SEQUENCE);
    expect(new Set(g.nodes.keys())).toEqual(new Set(["a", "b"]));
    expect(g.nodes.get("a")!.kind).toBe("action");
    expect(g.edges.length).toBe(1);
    expect([g.edges[0]!.src, g.edges[0]!.dst]).toEqual(["a", "b"]);
    expect(g.edges[0]!.artifacts).toEqual(["x.md"]);
  });

  test("prompts attached", () => {
    const g = parseLoop(SEQUENCE);
    expect(g.nodes.get("a")!.prompt).toContain("write x.md");
    expect(g.nodes.get("b")!.prompt).toContain("read x.md");
  });
});

describe("TestDecision", () => {
  test("decision kind and cap", () => {
    const g = parseLoop(DECISION);
    expect(g.nodes.get("c")!.kind).toBe("decision");
    expect(g.nodes.get("c")!.cap).toBe(3);
  });

  test("loop derived", () => {
    const g = parseLoop(DECISION);
    expect(g.loops.length).toBe(1);
    const loop = g.loops[0]!;
    expect(loop.stopCheck).toBe("c");
    expect(loop.cap).toBe(3);
    expect(loop.continueEdge.dst).toBe("s");
    expect(loop.exitEdge!.dst).toBe("done");
  });

  test("done is terminal", () => {
    const g = parseLoop(DECISION);
    expect(g.isTerminal("done")).toBe(true);
    expect(g.isTerminal("s")).toBe(false);
  });
});

describe("TestExampleAE1", () => {
  test("parses and loops", () => {
    const g = parseLoop(exampleText());
    expect(g.loops.length).toBe(1);
    const loop = g.loops[0]!;
    expect(loop.stopCheck).toBe("check");
    expect(loop.cap).toBe(5);
    expect(loop.continueEdge.dst).toBe("fix");
    expect(loop.exitEdge!.dst).toBe("done");
  });

  test("back edge and artifacts", () => {
    const g = parseLoop(exampleText());
    const back = g.edges.filter((e) => e.src === "fix" && e.dst === "review");
    expect(back.length).toBe(1);
    expect(back[0]!.artifacts).toEqual(["changed.md"]);
    const rc = g.edges.filter((e) => e.src === "review" && e.dst === "check");
    expect(rc[0]!.artifacts).toEqual(["findings.md"]);
  });

  test("prompts and terminal", () => {
    const g = parseLoop(exampleText());
    for (const nid of ["review", "check", "fix"]) {
      expect(g.nodes.get(nid)!.prompt).toBeTruthy();
    }
    expect(g.isTerminal("done")).toBe(true);
  });

  test("title comes from the H1", () => {
    expect(parseLoop(exampleText()).title).toBe("Review until clean");
  });

  test("title is the first H1", () => {
    expect(parseLoop(SEQUENCE).title).toBe("t"); // SEQUENCE's first line is `# t`
  });
});

describe("TestParallel", () => {
  test("subgraph group", () => {
    const g = parseLoop(PARALLEL);
    expect(g.groups.get("checks")).toEqual(["lint", "types"]);
    expect(g.nodes.get("lint")!.group).toBe("checks");
    expect(g.nodes.get("types")!.group).toBe("checks");
  });

  test("fan in", () => {
    const g = parseLoop(PARALLEL);
    const ins = g.inEdges("sum");
    expect(ins.length).toBe(2);
    const arts = ins.flatMap((e) => e.artifacts).sort();
    expect(arts).toEqual(["lint.md", "types.md"]);
  });
});

describe("TestShared", () => {
  test("shared marker", () => {
    const g = parseLoop(SHARED);
    expect(g.nodes.get("b")!.shared).toBe(true);
    expect(g.nodes.get("a")!.shared).toBe(false);
  });
});

describe("TestDescription", () => {
  test("label split into name and description", () => {
    const g = parseLoop(DESCRIBED);
    expect(g.nodes.get("a")!.label).toBe("Alpha");
    expect(g.nodes.get("a")!.description).toBe("does the alpha thing");
  });

  test("no description is null", () => {
    const g = parseLoop(DESCRIBED);
    expect(g.nodes.get("b")!.label).toBe("B");
    expect(g.nodes.get("b")!.description).toBeNull();
  });

  test("decision keeps cap and gets description", () => {
    const g = parseLoop(DESCRIBED);
    expect(g.nodes.get("c")!.kind).toBe("decision");
    expect(g.nodes.get("c")!.cap).toBe(2); // cap still parsed from the name part
    expect(g.nodes.get("c")!.description).toBe("gate the loop");
  });
});

describe("TestGuard", () => {
  test("guard split from artifacts", () => {
    const g = parseLoop(GUARDED);
    const cs = g.edges.find((e) => e.src === "c" && e.dst === "s")!;
    const cd = g.edges.find((e) => e.src === "c" && e.dst === "done")!;
    expect([cs.guard, cs.artifacts]).toEqual(["yes", ["y.md"]]);
    expect([cd.guard, cd.artifacts]).toEqual(["no", ["y.md"]]);
  });

  test("unguarded edge has no guard", () => {
    const g = parseLoop(GUARDED);
    const sc = g.edges.find((e) => e.src === "s" && e.dst === "c")!;
    expect(sc.guard).toBeNull();
    expect(sc.artifacts).toEqual(["y.md"]);
  });

  test("guards ride the loop edges", () => {
    const g = parseLoop(GUARDED);
    const loop = g.loops[0]!;
    expect([loop.continueEdge.dst, loop.continueEdge.guard]).toEqual(["s", "yes"]);
    expect([loop.exitEdge!.dst, loop.exitEdge!.guard]).toEqual(["done", "no"]);
  });

  test("dotted artifact is not a guard", () => {
    // A bare `.md` label must stay an artifact — the guard must not swallow it.
    const g = parseLoop(SEQUENCE);
    expect(g.edges[0]!.guard).toBeNull();
    expect(g.edges[0]!.artifacts).toEqual(["x.md"]);
  });
});

describe("TestErrors", () => {
  test("no mermaid block", () => {
    expect(() => parseLoop("# just markdown, no graph\n")).toThrow(LoopParseError);
  });

  test("no flowchart header", () => {
    expect(() => parseLoop("```mermaid\n    a --> b\n```\n")).toThrow(LoopParseError);
  });

  test("count blocks", () => {
    expect(countMermaidBlocks(SEQUENCE)).toBe(1);
  });
});
