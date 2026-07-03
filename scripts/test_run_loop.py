#!/usr/bin/env python3
"""Tests for the run driver (stdlib unittest; run with python3.8+).

Uses a fake launcher: it writes each node's declared output files and returns a
canned verdict/session id, so the walk, loops, caps, and resume are exercised
deterministically without spawning a real `claude -p`.
"""
import json
import sys
import tempfile
import threading
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from run_loop import LaunchResult, RunError, run  # noqa: E402

EXAMPLE = Path(__file__).resolve().parent.parent / "assets" / "example-loop.md"

SEQ = """# t
```mermaid
flowchart TD
    a["A"] -->|x.md| b["B"]
```
## Prompts
### a
write x.md
### b
read x.md
"""

SEQ_SHARED = """# t
```mermaid
flowchart TD
    a["A"] -->|x.md| b["B"]:::shared
```
## Prompts
### a
write x.md
### b
read x.md
"""

SEQ3 = """# t
```mermaid
flowchart TD
    a["A"] -->|x.md| b["B"]
    b -->|y.md| c["done"]
```
## Prompts
### a
write x.md
### b
read x.md; write y.md
"""

CAP2 = """# cap2
```mermaid
flowchart TD
    work["work"] -->|w.md| gate{"again? (stop after 2)"}
    gate -->|w.md| work
    gate --> done["done"]
```
## Prompts
### work
do work; write w.md
### gate
read w.md; end CONTINUE or STOP
"""

PARALLEL_RUN = """# parallel
```mermaid
flowchart TD
    subgraph checks [run in parallel]
        lint["lint"]
        types["types"]
    end
    lint -->|lint.md| summarize["summarize"]
    types -->|types.md| summarize
```
## Prompts
### lint
run lint; write lint.md
### types
run types; write types.md
### summarize
read lint.md and types.md
"""


class FakeLauncher:
    def __init__(self, verdicts=None, skip_outputs=None):
        self.calls = []
        self.verdicts = {k: list(v) for k, v in (verdicts or {}).items()}
        self.skip = set(skip_outputs or [])
        self._lock = threading.Lock()

    def __call__(self, spec):
        if spec.node_id not in self.skip:
            for p in spec.output_paths:
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(f"from {spec.node_id}")
        with self._lock:
            self.calls.append(spec)
            n = len(self.calls)
            queue = self.verdicts.get(spec.node_id)
            text = queue.pop(0) if queue else ""
        return LaunchResult(result_text=text, session_id=f"sid-{spec.node_id}-{n}")

    def ids(self):
        return [c.node_id for c in self.calls]

    def spec_for(self, node_id):
        return next(c for c in self.calls if c.node_id == node_id)


def _write(tmp, text, name="loop.md"):
    p = Path(tmp) / name
    p.write_text(text)
    return p


class TestU4Core(unittest.TestCase):
    def test_dry_run_spawns_nothing(self):
        def explode(spec):  # would be called only if the walk spawned
            raise AssertionError("dry-run must not spawn")
        result = run(EXAMPLE, launcher=explode, dry_run=True)
        nodes = [r["node"] for r in result["plan"]]
        self.assertEqual(set(nodes), {"review", "check", "fix", "done"})
        review = next(r for r in result["plan"] if r["node"] == "review")
        self.assertEqual(review["writes"], ["findings.md"])

    def test_sequence_threads_artifact(self):
        with tempfile.TemporaryDirectory() as tmp:
            loop = _write(tmp, SEQ)
            launcher = FakeLauncher()
            run(loop, run_dir=Path(tmp) / "run", launcher=launcher, fresh=True)
            self.assertEqual(launcher.ids(), ["a", "b"])
            b_inputs = [p.name for p in launcher.spec_for("b").input_paths]
            self.assertIn("x.md", b_inputs)

    def test_shared_resumes_predecessor(self):
        with tempfile.TemporaryDirectory() as tmp:
            loop = _write(tmp, SEQ_SHARED)
            launcher = FakeLauncher()
            run(loop, run_dir=Path(tmp) / "run", launcher=launcher, fresh=True)
            a_session = launcher.spec_for("a").node_id  # sanity
            self.assertEqual(a_session, "a")
            self.assertEqual(launcher.spec_for("b").resume_session_id, "sid-a-1")
            self.assertIsNone(launcher.spec_for("a").resume_session_id)

    def test_resume_from_saved_cursor(self):
        with tempfile.TemporaryDirectory() as tmp:
            loop = _write(tmp, SEQ3)
            run_dir = Path(tmp) / "run"
            run_dir.mkdir(parents=True)
            (run_dir / "x.md").write_text("a already ran")
            (run_dir / ".state.json").write_text(json.dumps(
                {"cursor": "b", "iters": {}, "sessions": {"a": "sid-a-1"}, "steps": ["a"]}
            ))
            launcher = FakeLauncher()
            run(loop, run_dir=run_dir, launcher=launcher)  # not fresh -> resume
            self.assertEqual(launcher.ids(), ["b"])  # a was skipped

    def test_missing_output_aborts(self):
        with tempfile.TemporaryDirectory() as tmp:
            loop = _write(tmp, SEQ)
            launcher = FakeLauncher(skip_outputs={"a"})
            with self.assertRaises(RunError):
                run(loop, run_dir=Path(tmp) / "run", launcher=launcher, fresh=True)


class TestU5Loops(unittest.TestCase):
    def test_loop_converges_on_stop(self):
        with tempfile.TemporaryDirectory() as tmp:
            loop = _write(tmp, EXAMPLE.read_text())
            launcher = FakeLauncher(verdicts={"check": ["CONTINUE", "CONTINUE", "STOP"]})
            result = run(loop, run_dir=Path(tmp) / "run", launcher=launcher, fresh=True)
            ids = launcher.ids()
            self.assertEqual(ids.count("fix"), 2)
            self.assertEqual(ids.count("review"), 3)
            self.assertEqual(ids.count("check"), 3)
            self.assertIsNotNone(result["run_dir"])

    def test_cap_halts_runaway_loop(self):
        with tempfile.TemporaryDirectory() as tmp:
            loop = _write(tmp, CAP2)
            launcher = FakeLauncher(verdicts={"gate": ["CONTINUE"] * 10})
            run(loop, run_dir=Path(tmp) / "run", launcher=launcher, fresh=True)
            ids = launcher.ids()
            self.assertEqual(ids.count("work"), 3)   # initial + cap(2) loop-backs
            self.assertEqual(ids.count("gate"), 3)


BRANCH = """# branch
```mermaid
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
```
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
"""


class TestForwardBranch(unittest.TestCase):
    def _run(self, tmp, verdict):
        loop = _write(tmp, BRANCH)
        launcher = FakeLauncher(verdicts={"gate": [verdict]} if verdict is not None else {})
        run(loop, run_dir=Path(tmp) / "run", launcher=launcher, fresh=True)
        return launcher.ids()

    def test_yes_runs_the_review_group(self):
        with tempfile.TemporaryDirectory() as tmp:
            ids = self._run(tmp, "YES")
            self.assertEqual(set(ids), {"start", "gate", "review", "effect", "report"})
            self.assertEqual(ids[-1], "report")

    def test_no_stops_before_the_review(self):
        with tempfile.TemporaryDirectory() as tmp:
            ids = self._run(tmp, "NO")
            self.assertEqual(ids, ["start", "gate"])  # stops at the terminal, review never runs

    def test_unrecognized_verdict_fails_safe_to_terminal(self):
        with tempfile.TemporaryDirectory() as tmp:
            ids = self._run(tmp, "maybe?")
            self.assertNotIn("review", ids)  # fail-safe takes the run-ending branch


class TestU6Parallel(unittest.TestCase):
    def test_parallel_then_join(self):
        with tempfile.TemporaryDirectory() as tmp:
            loop = _write(tmp, PARALLEL_RUN)
            launcher = FakeLauncher()
            run(loop, run_dir=Path(tmp) / "run", launcher=launcher, fresh=True)
            ids = launcher.ids()
            self.assertEqual(set(ids), {"lint", "types", "summarize"})
            self.assertEqual(ids[-1], "summarize")  # join runs after the whole group
            sum_inputs = sorted(p.name for p in launcher.spec_for("summarize").input_paths)
            self.assertEqual(sum_inputs, ["lint.md", "types.md"])


# --- progress instrumentation (U2) -------------------------------------------

PARALLEL3 = """# parallel3
```mermaid
flowchart TD
    subgraph checks [run in parallel]
        a1["a1"]
        a2["a2"]
        a3["a3"]
    end
    a1 -->|a1.md| summ["summ"]
    a2 -->|a2.md| summ
    a3 -->|a3.md| summ
```
## Prompts
### a1
write a1.md
### a2
write a2.md
### a3
write a3.md
### summ
read all three
"""

# A parallel group whose members fan out to two distinct joins. `_group_join`
# rejects this AFTER the members have run — a structural abort that
# `validate_loop.py` does not catch, so the emitted `failed` event is the only
# completion signal (R9 crash arm).
TWO_JOIN = """# twojoin
```mermaid
flowchart TD
    subgraph g [in parallel]
        p1["p1"]
        p2["p2"]
    end
    p1 -->|p1.md| j1["j1"]
    p2 -->|p2.md| j2["j2"]
```
## Prompts
### p1
write p1.md
### p2
write p2.md
"""

# A forward branch whose fail-safe edge (into the terminal) carries no guard, so
# an unrecognized verdict records the `"fallback"` sentinel rather than a word.
FALLBACK_BRANCH = """# fallback
```mermaid
flowchart TD
    start["start"] -->|s.md| gate{"go?"}
    gate -->|yes: s.md| work["work"]
    gate --> done["done"]
```
## Prompts
### start
write s.md
### gate
end YES or NO
### work
write w.md
"""


def _progress(run_dir):
    """Parse the run's .progress.jsonl into a list of event dicts (empty if none)."""
    log = Path(run_dir) / ".progress.jsonl"
    if not log.exists():
        return []
    return [json.loads(line) for line in log.read_text().splitlines() if line.strip()]


class ProgressProbeLauncher(FakeLauncher):
    """Captures, per node, the event phases already in the log when the node is launched.

    Because the recorder writes `start` before the blocking launcher call (R1), a
    launcher that reads the log at call time must see its own `start` and not yet
    its `end`.
    """

    def __init__(self, **kw):
        super().__init__(**kw)
        self.phases_at_call = {}

    def __call__(self, spec):
        log = spec.run_dir / ".progress.jsonl"
        phases = []
        if log.exists():
            for line in log.read_text().splitlines():
                if line.strip():
                    e = json.loads(line)
                    if e.get("node") == spec.node_id:
                        phases.append(e["phase"])
        self.phases_at_call[spec.node_id] = phases
        return super().__call__(spec)


class TestProgressEvents(unittest.TestCase):
    def test_start_written_before_blocking_call(self):  # R1
        with tempfile.TemporaryDirectory() as tmp:
            loop = _write(tmp, SEQ)
            run_dir = Path(tmp) / "run"
            launcher = ProgressProbeLauncher()
            run(loop, run_dir=run_dir, launcher=launcher, fresh=True)
            # When `a` was invoked, its own start was already on disk; its end was not.
            self.assertEqual(launcher.phases_at_call["a"], ["start"])
            events = _progress(run_dir)
            a_phases = [e["phase"] for e in events if e.get("node") == "a"]
            self.assertEqual(a_phases[:2], ["start", "end"])  # start precedes end

    def test_each_node_has_one_end_after_its_start(self):  # R2
        with tempfile.TemporaryDirectory() as tmp:
            loop = _write(tmp, SEQ)
            run_dir = Path(tmp) / "run"
            run(loop, run_dir=run_dir, launcher=FakeLauncher(), fresh=True)
            events = _progress(run_dir)
            for node in ("a", "b"):
                phases = [e["phase"] for e in events if e.get("node") == node]
                self.assertEqual(phases, ["start", "end"])

    def test_loop_records_verdicts_in_order(self):  # AE2 / R3
        with tempfile.TemporaryDirectory() as tmp:
            loop = _write(tmp, EXAMPLE.read_text())
            run_dir = Path(tmp) / "run"
            launcher = FakeLauncher(verdicts={"check": ["CONTINUE", "CONTINUE", "STOP"]})
            run(loop, run_dir=run_dir, launcher=launcher, fresh=True)
            verdicts = [e["verdict"] for e in _progress(run_dir)
                        if e["phase"] == "decision" and e["node"] == "check"]
            self.assertEqual(verdicts, ["CONTINUE", "CONTINUE", "STOP"])

    def test_forward_branch_records_chosen_guard(self):  # R3
        for verdict, expected in (("YES", "yes"), ("NO", "no")):
            with tempfile.TemporaryDirectory() as tmp:
                loop = _write(tmp, BRANCH)
                run_dir = Path(tmp) / "run"
                launcher = FakeLauncher(verdicts={"gate": [verdict]})
                run(loop, run_dir=run_dir, launcher=launcher, fresh=True)
                decisions = [e["verdict"] for e in _progress(run_dir)
                             if e["phase"] == "decision" and e["node"] == "gate"]
                self.assertEqual(decisions, [expected])

    def test_forward_branch_fallback_sentinel(self):  # R3 fail-safe
        with tempfile.TemporaryDirectory() as tmp:
            loop = _write(tmp, FALLBACK_BRANCH)
            run_dir = Path(tmp) / "run"
            launcher = FakeLauncher(verdicts={"gate": ["maybe?"]})  # matches no guard
            run(loop, run_dir=run_dir, launcher=launcher, fresh=True)
            decisions = [e["verdict"] for e in _progress(run_dir)
                         if e["phase"] == "decision" and e["node"] == "gate"]
            self.assertEqual(decisions, ["fallback"])

    def test_parallel_group_records_each_member(self):  # AE3 / R4
        with tempfile.TemporaryDirectory() as tmp:
            loop = _write(tmp, PARALLEL3)
            run_dir = Path(tmp) / "run"
            run(loop, run_dir=run_dir, launcher=FakeLauncher(), fresh=True)
            events = _progress(run_dir)
            for member in ("a1", "a2", "a3"):
                phases = [e["phase"] for e in events if e.get("node") == member]
                self.assertEqual(phases, ["start", "end"])  # one start + one end each
            starts = [e["node"] for e in events if e["phase"] == "start"]
            self.assertEqual(sorted(s for s in starts if s.startswith("a")), ["a1", "a2", "a3"])

    def test_loop_node_iter_counts_per_node(self):  # AE4
        with tempfile.TemporaryDirectory() as tmp:
            loop = _write(tmp, EXAMPLE.read_text())
            run_dir = Path(tmp) / "run"
            launcher = FakeLauncher(verdicts={"check": ["CONTINUE", "CONTINUE", "STOP"]})
            run(loop, run_dir=run_dir, launcher=launcher, fresh=True)
            events = _progress(run_dir)
            # `fix` is the continue-edge node — where per-node counting differs from
            # iters[stop_check]. It runs twice; each start shows its own launch count.
            fix_starts = [e for e in events if e["phase"] == "start" and e["node"] == "fix"]
            self.assertEqual([e["iter"] for e in fix_starts], [1, 2])
            self.assertEqual([e["cap"] for e in fix_starts], [5, 5])
            # No loop member ever shows an iter above the cap.
            loop_iters = [e["iter"] for e in events
                          if e["phase"] == "start" and e["iter"] is not None]
            self.assertTrue(all(i <= 5 for i in loop_iters))

    def test_non_loop_node_has_null_iter(self):  # AE4 (omitted segment)
        with tempfile.TemporaryDirectory() as tmp:
            loop = _write(tmp, SEQ)
            run_dir = Path(tmp) / "run"
            run(loop, run_dir=run_dir, launcher=FakeLauncher(), fresh=True)
            starts = [e for e in _progress(run_dir) if e["phase"] == "start"]
            self.assertTrue(all(e["iter"] is None and e["cap"] is None for e in starts))

    def test_node_failure_emits_failed_naming_node(self):  # R9 crash arm — node failure
        with tempfile.TemporaryDirectory() as tmp:
            loop = _write(tmp, SEQ)
            run_dir = Path(tmp) / "run"
            launcher = FakeLauncher(skip_outputs={"a"})  # a writes nothing -> RunError
            with self.assertRaises(RunError):
                run(loop, run_dir=run_dir, launcher=launcher, fresh=True)
            events = _progress(run_dir)
            failed = [e for e in events if e["phase"] == "failed"]
            self.assertEqual(len(failed), 1)
            self.assertTrue(failed[0]["node"] == "a" or "a" in failed[0]["error"])
            self.assertFalse([e for e in events if e["phase"] == "done"])  # no done on abort

    def test_structural_abort_emits_failed(self):  # R9 crash arm — structural abort
        with tempfile.TemporaryDirectory() as tmp:
            loop = _write(tmp, TWO_JOIN)
            run_dir = Path(tmp) / "run"
            with self.assertRaises(RunError):
                run(loop, run_dir=run_dir, launcher=FakeLauncher(), fresh=True)
            events = _progress(run_dir)
            # Members ran, then the multi-join aborted: a terminal event must exist so
            # a viewer does not spin forever.
            self.assertEqual(sorted(e["node"] for e in events
                                    if e["phase"] == "start"), ["p1", "p2"])
            failed = [e for e in events if e["phase"] == "failed"]
            self.assertEqual(len(failed), 1)
            self.assertIsNone(failed[0]["node"])  # structural abort: not attributable to one node

    def test_done_emitted_once_and_not_on_reinvocation(self):  # R9 clean finish
        with tempfile.TemporaryDirectory() as tmp:
            loop = _write(tmp, SEQ)
            run_dir = Path(tmp) / "run"
            run(loop, run_dir=run_dir, launcher=FakeLauncher(), fresh=True)
            done = [e for e in _progress(run_dir) if e["phase"] == "done"]
            self.assertEqual(len(done), 1)
            self.assertEqual(done[0]["steps"], 2)  # a, b
            # Re-invoking a completed run (cursor already None) appends no second done.
            run(loop, run_dir=run_dir, launcher=FakeLauncher())  # not fresh
            done = [e for e in _progress(run_dir) if e["phase"] == "done"]
            self.assertEqual(len(done), 1)

    def test_fresh_truncates_progress_log(self):  # R5
        with tempfile.TemporaryDirectory() as tmp:
            loop = _write(tmp, SEQ)
            run_dir = Path(tmp) / "run"
            run(loop, run_dir=run_dir, launcher=FakeLauncher(), fresh=True)
            first = len(_progress(run_dir))
            run(loop, run_dir=run_dir, launcher=FakeLauncher(), fresh=True)  # start over
            self.assertEqual(len(_progress(run_dir)), first)  # not doubled

    def test_dry_run_writes_no_progress_log(self):  # R5
        with tempfile.TemporaryDirectory() as tmp:
            loop = _write(tmp, EXAMPLE.read_text())
            run_dir = Path(tmp) / "run"
            run(loop, run_dir=run_dir, launcher=FakeLauncher(), dry_run=True)
            self.assertFalse((run_dir / ".progress.jsonl").exists())


if __name__ == "__main__":
    unittest.main(verbosity=2)
