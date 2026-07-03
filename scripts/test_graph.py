#!/usr/bin/env python3
"""Tests for the loop.md graph parser (stdlib unittest; run with python3)."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from _graph import LoopParseError, count_mermaid_blocks, parse_loop  # noqa: E402

EXAMPLE = Path(__file__).resolve().parent.parent / "assets" / "example-loop.md"

SEQUENCE = """# t
```mermaid
flowchart TD
    a["A"] -->|x.md| b["B"]
```
## Prompts
### a
do a; write x.md
### b
read x.md
"""

DECISION = """# t
```mermaid
flowchart TD
    s["S"] -->|y.md| c{"ok? (stop after 3)"}
    c -->|y.md| s
    c --> done["done"]
```
## Prompts
### s
do s
### c
read y.md; end with CONTINUE or STOP
"""

PARALLEL = """# t
```mermaid
flowchart TD
    subgraph checks [run in parallel]
        lint["lint"]
        types["types"]
    end
    lint -->|lint.md| sum["summarize"]
    types -->|types.md| sum
```
## Prompts
### lint
run lint
### types
run types
### sum
read lint.md and types.md
"""

SHARED = """# t
```mermaid
flowchart TD
    a["A"] -->|x.md| b["B"]:::shared
```
## Prompts
### a
do a
### b
do b
"""

DESCRIBED = """# t
```mermaid
flowchart TD
    a["Alpha<br/><i><font color='#888'>does the alpha thing</font></i>"] -->|x.md| b["B"]
    b -->|y.md| c{"ok? (stop after 2)<br/><i>gate the loop</i>"}
    c -->|y.md| b
    c --> done["done"]
```
## Prompts
### a
do alpha
### b
do b
### c
read y.md; CONTINUE or STOP
"""


class TestSequence(unittest.TestCase):
    def test_nodes_and_edge_artifact(self):
        g = parse_loop(SEQUENCE)
        self.assertEqual(set(g.nodes), {"a", "b"})
        self.assertEqual(g.nodes["a"].kind, "action")
        self.assertEqual(len(g.edges), 1)
        self.assertEqual((g.edges[0].src, g.edges[0].dst), ("a", "b"))
        self.assertEqual(g.edges[0].artifacts, ["x.md"])

    def test_prompts_attached(self):
        g = parse_loop(SEQUENCE)
        self.assertIn("write x.md", g.nodes["a"].prompt)
        self.assertIn("read x.md", g.nodes["b"].prompt)


class TestDecision(unittest.TestCase):
    def test_decision_kind_and_cap(self):
        g = parse_loop(DECISION)
        self.assertEqual(g.nodes["c"].kind, "decision")
        self.assertEqual(g.nodes["c"].cap, 3)

    def test_loop_derived(self):
        g = parse_loop(DECISION)
        self.assertEqual(len(g.loops), 1)
        loop = g.loops[0]
        self.assertEqual(loop.stop_check, "c")
        self.assertEqual(loop.cap, 3)
        self.assertEqual(loop.continue_edge.dst, "s")
        self.assertEqual(loop.exit_edge.dst, "done")

    def test_done_is_terminal(self):
        g = parse_loop(DECISION)
        self.assertTrue(g.is_terminal("done"))
        self.assertFalse(g.is_terminal("s"))


class TestExampleAE1(unittest.TestCase):
    def test_parses_and_loops(self):
        g = parse_loop(EXAMPLE.read_text())
        self.assertEqual(len(g.loops), 1)
        loop = g.loops[0]
        self.assertEqual(loop.stop_check, "check")
        self.assertEqual(loop.cap, 5)
        self.assertEqual(loop.continue_edge.dst, "fix")
        self.assertEqual(loop.exit_edge.dst, "done")

    def test_back_edge_and_artifacts(self):
        g = parse_loop(EXAMPLE.read_text())
        back = [e for e in g.edges if e.src == "fix" and e.dst == "review"]
        self.assertEqual(len(back), 1)
        self.assertEqual(back[0].artifacts, ["changed.md"])
        rc = [e for e in g.edges if e.src == "review" and e.dst == "check"]
        self.assertEqual(rc[0].artifacts, ["findings.md"])

    def test_prompts_and_terminal(self):
        g = parse_loop(EXAMPLE.read_text())
        for nid in ("review", "check", "fix"):
            self.assertTrue(g.nodes[nid].prompt, f"{nid} should have a prompt")
        self.assertTrue(g.is_terminal("done"))


class TestParallel(unittest.TestCase):
    def test_subgraph_group(self):
        g = parse_loop(PARALLEL)
        self.assertEqual(g.groups.get("checks"), ["lint", "types"])
        self.assertEqual(g.nodes["lint"].group, "checks")
        self.assertEqual(g.nodes["types"].group, "checks")

    def test_fan_in(self):
        g = parse_loop(PARALLEL)
        ins = g.in_edges("sum")
        self.assertEqual(len(ins), 2)
        arts = sorted(a for e in ins for a in e.artifacts)
        self.assertEqual(arts, ["lint.md", "types.md"])


class TestShared(unittest.TestCase):
    def test_shared_marker(self):
        g = parse_loop(SHARED)
        self.assertTrue(g.nodes["b"].shared)
        self.assertFalse(g.nodes["a"].shared)


class TestDescription(unittest.TestCase):
    def test_label_split_into_name_and_description(self):
        g = parse_loop(DESCRIBED)
        self.assertEqual(g.nodes["a"].label, "Alpha")
        self.assertEqual(g.nodes["a"].description, "does the alpha thing")

    def test_no_description_is_none(self):
        g = parse_loop(DESCRIBED)
        self.assertEqual(g.nodes["b"].label, "B")
        self.assertIsNone(g.nodes["b"].description)

    def test_decision_keeps_cap_and_gets_description(self):
        g = parse_loop(DESCRIBED)
        self.assertEqual(g.nodes["c"].kind, "decision")
        self.assertEqual(g.nodes["c"].cap, 2)  # cap still parsed from the name part
        self.assertEqual(g.nodes["c"].description, "gate the loop")


GUARDED = """# t
```mermaid
flowchart TD
    s["S"] -->|y.md| c{"ok? (stop after 2)"}
    c -->|yes: y.md| s
    c -->|no: y.md| done["done"]
```
## Prompts
### s
do s
### c
read y.md; CONTINUE or STOP
"""


class TestGuard(unittest.TestCase):
    def test_guard_split_from_artifacts(self):
        g = parse_loop(GUARDED)
        cs = next(e for e in g.edges if e.src == "c" and e.dst == "s")
        cd = next(e for e in g.edges if e.src == "c" and e.dst == "done")
        self.assertEqual((cs.guard, cs.artifacts), ("yes", ["y.md"]))
        self.assertEqual((cd.guard, cd.artifacts), ("no", ["y.md"]))

    def test_unguarded_edge_has_no_guard(self):
        g = parse_loop(GUARDED)
        sc = next(e for e in g.edges if e.src == "s" and e.dst == "c")
        self.assertIsNone(sc.guard)
        self.assertEqual(sc.artifacts, ["y.md"])

    def test_guards_ride_the_loop_edges(self):
        g = parse_loop(GUARDED)
        loop = g.loops[0]
        self.assertEqual((loop.continue_edge.dst, loop.continue_edge.guard), ("s", "yes"))
        self.assertEqual((loop.exit_edge.dst, loop.exit_edge.guard), ("done", "no"))

    def test_dotted_artifact_is_not_a_guard(self):
        # A bare `.md` label must stay an artifact — the guard must not swallow it.
        g = parse_loop(SEQUENCE)
        self.assertIsNone(g.edges[0].guard)
        self.assertEqual(g.edges[0].artifacts, ["x.md"])


class TestErrors(unittest.TestCase):
    def test_no_mermaid_block(self):
        with self.assertRaises(LoopParseError):
            parse_loop("# just markdown, no graph\n")

    def test_no_flowchart_header(self):
        with self.assertRaises(LoopParseError):
            parse_loop("```mermaid\n    a --> b\n```\n")

    def test_count_blocks(self):
        self.assertEqual(count_mermaid_blocks(SEQUENCE), 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
