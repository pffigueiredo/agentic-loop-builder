#!/usr/bin/env python3
"""Tests for validate_loop (stdlib unittest; run with python3.8+)."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from _graph import parse_loop  # noqa: E402
from validate_loop import check_loop, main  # noqa: E402

EXAMPLE = Path(__file__).resolve().parent.parent / "assets" / "example-loop.md"

NO_STOPCHECK = """# t
```mermaid
flowchart TD
    a["A"] -->|x.md| b["B"]
    b -->|x.md| a
```
## Prompts
### a
do a
### b
do b
"""

NO_CAP = """# t
```mermaid
flowchart TD
    s["S"] -->|y.md| c{"ok?"}
    c -->|y.md| s
    c --> done["done"]
```
## Prompts
### s
do s
### c
read y.md; end CONTINUE or STOP
"""

MISSING_PROMPT = """# t
```mermaid
flowchart TD
    a["A"] -->|x.md| b["B"]
    b -->|x.md| c["C"]
```
## Prompts
### a
do a
### c
do c
"""

NO_ARTIFACT = """# t
```mermaid
flowchart TD
    a["A"] --> b["B"]
    b -->|y.md| c["C"]
```
## Prompts
### a
do a
### b
do b
### c
do c
"""


UNGUARDED_BRANCH = """# t
```mermaid
flowchart TD
    s["S"] -->|x.md| c{"which?"}
    c -->|a.md| left["left"]
    c -->|b.md| right["right"]
```
## Prompts
### s
do s
### c
pick
### left
do left
### right
do right
"""

GUARDED_BRANCH = """# t
```mermaid
flowchart TD
    s["S"] -->|x.md| c{"which?"}
    c -->|yes: x.md| left["left"]
    c -->|no: x.md| right["right"]
```
## Prompts
### s
do s
### c
end YES or NO
### left
do left
### right
do right
"""


def problems_for(text):
    return check_loop(parse_loop(text))


class TestValidate(unittest.TestCase):
    def test_example_is_clean(self):
        self.assertEqual(problems_for(EXAMPLE.read_text()), [])

    def test_example_exit_code(self):
        self.assertEqual(main(["validate_loop.py", str(EXAMPLE)]), 0)

    def test_loop_without_stopcheck(self):
        probs = problems_for(NO_STOPCHECK)
        self.assertTrue(any("stop-check" in p for p in probs), probs)

    def test_loop_without_cap(self):
        probs = problems_for(NO_CAP)
        self.assertTrue(any("cap" in p for p in probs), probs)

    def test_node_missing_prompt(self):
        probs = problems_for(MISSING_PROMPT)
        self.assertTrue(any("prompt" in p and "'b'" in p for p in probs), probs)

    def test_edge_without_artifact(self):
        probs = problems_for(NO_ARTIFACT)
        self.assertTrue(any("names no artifact" in p for p in probs), probs)

    def test_unguarded_branch_is_flagged(self):
        probs = problems_for(UNGUARDED_BRANCH)
        self.assertTrue(any("guard" in p and "'c'" in p for p in probs), probs)

    def test_guarded_branch_is_clean(self):
        self.assertEqual(problems_for(GUARDED_BRANCH), [])

    def test_usage_error_exit_code(self):
        self.assertEqual(main(["validate_loop.py"]), 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
