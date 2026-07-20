import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { parseLoop } from "./graph.ts";
import { checkLoop, mainValidate } from "./validate.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const EXAMPLE = resolve(HERE, "..", "assets", "example-loop.md");
const exampleText = (): string => readFileSync(EXAMPLE, { encoding: "utf-8" });

const NO_STOPCHECK = `# t
\`\`\`mermaid
flowchart TD
    a["A"] -->|x.md| b["B"]
    b -->|x.md| a
\`\`\`
## Prompts
### a
do a
### b
do b
`;

const NO_CAP = `# t
\`\`\`mermaid
flowchart TD
    s["S"] -->|y.md| c{"ok?"}
    c -->|y.md| s
    c --> done["done"]
\`\`\`
## Prompts
### s
do s
### c
read y.md; end CONTINUE or STOP
`;

const MISSING_PROMPT = `# t
\`\`\`mermaid
flowchart TD
    a["A"] -->|x.md| b["B"]
    b -->|x.md| c["C"]
\`\`\`
## Prompts
### a
do a
### c
do c
`;

const NO_ARTIFACT = `# t
\`\`\`mermaid
flowchart TD
    a["A"] --> b["B"]
    b -->|y.md| c["C"]
\`\`\`
## Prompts
### a
do a
### b
do b
### c
do c
`;

const UNGUARDED_BRANCH = `# t
\`\`\`mermaid
flowchart TD
    s["S"] -->|x.md| c{"which?"}
    c -->|a.md| left["left"]
    c -->|b.md| right["right"]
\`\`\`
## Prompts
### s
do s
### c
pick
### left
do left
### right
do right
`;

const GUARDED_BRANCH = `# t
\`\`\`mermaid
flowchart TD
    s["S"] -->|x.md| c{"which?"}
    c -->|yes: x.md| left["left"]
    c -->|no: x.md| right["right"]
\`\`\`
## Prompts
### s
do s
### c
end YES or NO
### left
do left
### right
do right
`;

const PARALLEL_IN_SESSION = `# t
\`\`\`mermaid
flowchart TD
    subgraph outer [outer]
        a["A"] -->|x.md| b["B"]
        subgraph inner [in parallel]
            lint["lint"]
            types["types"]
        end
        b -->|y.md| lint
        b -->|y.md| types
        lint -->|lint.md| sum["summarize"]
        types -->|types.md| sum
    end
    classDef session fill:#fef3c7,stroke:#f59e0b,stroke-dasharray:4 4;
    class outer session
\`\`\`
## Prompts
### a
do a; write x.md
### b
read x.md; write y.md
### lint
run lint; write lint.md
### types
run types; write types.md
### sum
read lint.md and types.md
`;

const SESSION_WITH_LOOP = `# t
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

function problemsFor(text: string): string[] {
  return checkLoop(parseLoop(text));
}

describe("TestValidate", () => {
  test("example is clean", () => {
    expect(problemsFor(exampleText())).toEqual([]);
  });

  test("example exit code", () => {
    expect(mainValidate([EXAMPLE])).toBe(0);
  });

  test("loop without stopcheck", () => {
    const probs = problemsFor(NO_STOPCHECK);
    expect(probs.some((p) => p.includes("stop-check"))).toBe(true);
  });

  test("loop without cap", () => {
    const probs = problemsFor(NO_CAP);
    expect(probs.some((p) => p.includes("cap"))).toBe(true);
  });

  test("node missing prompt", () => {
    const probs = problemsFor(MISSING_PROMPT);
    expect(probs.some((p) => p.includes("prompt") && p.includes("'b'"))).toBe(true);
  });

  test("edge without artifact", () => {
    const probs = problemsFor(NO_ARTIFACT);
    expect(probs.some((p) => p.includes("names no artifact"))).toBe(true);
  });

  test("unguarded branch is flagged", () => {
    const probs = problemsFor(UNGUARDED_BRANCH);
    expect(probs.some((p) => p.includes("guard") && p.includes("'c'"))).toBe(true);
  });

  test("guarded branch is clean", () => {
    expect(problemsFor(GUARDED_BRANCH)).toEqual([]);
  });

  test("usage error exit code", () => {
    expect(mainValidate([])).toBe(2);
  });

  test("parallel group nested in session block is flagged", () => {
    const probs = problemsFor(PARALLEL_IN_SESSION);
    expect(probs.some((p) => p.includes("nested inside session block"))).toBe(true);
  });

  test("session block with a loop is clean", () => {
    expect(problemsFor(SESSION_WITH_LOOP)).toEqual([]);
  });
});

describe("TestValidateSessionExitCodes", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "validate-"));
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  test("parallel nested in session exits 1", () => {
    const p = join(tmp, "loop.md");
    writeFileSync(p, PARALLEL_IN_SESSION);
    expect(mainValidate([p])).toBe(1);
  });

  test("session block with a loop exits 0", () => {
    const p = join(tmp, "loop.md");
    writeFileSync(p, SESSION_WITH_LOOP);
    expect(mainValidate([p])).toBe(0);
  });
});
