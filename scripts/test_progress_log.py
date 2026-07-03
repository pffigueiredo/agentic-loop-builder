#!/usr/bin/env python3
"""Tests for the progress-log recorder (stdlib unittest; run with python3.8+).

These prove the on-disk contract the viewer depends on: well-formed one-object-
per-line JSON, monotonic unique `seq`, no interleaved/partial lines under
concurrent appends (the parallel-group case, R4), and that `fresh` truncates
while a resume appends with `seq` still climbing.
"""
import json
import sys
import tempfile
import threading
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from progress_log import ProgressLog  # noqa: E402


def _read(path):
    """Parse every line; fail loudly on any partial/interleaved line."""
    events = []
    for line in Path(path).read_text(encoding="utf-8").splitlines():
        if line.strip():
            events.append(json.loads(line))  # raises if a line is not one whole object
    return events


class TestHappyPath(unittest.TestCase):
    def test_start_then_end_appends_two_wellformed_lines(self):
        with tempfile.TemporaryDirectory() as tmp:
            log = ProgressLog(Path(tmp) / ".progress.jsonl")
            log.start("a", group=None, iter=None, cap=None)
            log.end("a")
            events = _read(Path(tmp) / ".progress.jsonl")
            self.assertEqual([e["phase"] for e in events], ["start", "end"])
            self.assertEqual([e["seq"] for e in events], [1, 2])  # increasing
            start = events[0]
            for field in ("seq", "phase", "node", "group", "iter", "cap", "t"):
                self.assertIn(field, start)
            self.assertEqual(start["node"], "a")
            self.assertIsInstance(start["t"], float)

    def test_start_carries_iter_and_cap(self):
        with tempfile.TemporaryDirectory() as tmp:
            log = ProgressLog(Path(tmp) / ".progress.jsonl")
            log.start("fix", group="checks", iter=3, cap=5)
            start = _read(Path(tmp) / ".progress.jsonl")[0]
            self.assertEqual((start["group"], start["iter"], start["cap"]), ("checks", 3, 5))


class TestThreadSafety(unittest.TestCase):
    def test_concurrent_start_end_no_interleave_unique_seq(self):
        # N threads each append a start+end. All 2N lines must be individually
        # parseable (no interleave) with unique seq values (R4 substrate).
        n = 20
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / ".progress.jsonl"
            log = ProgressLog(path)
            barrier = threading.Barrier(n)

            def worker(i):
                barrier.wait()  # maximize contention
                log.start(f"n{i}")
                log.end(f"n{i}")

            threads = [threading.Thread(target=worker, args=(i,)) for i in range(n)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()

            events = _read(path)  # raises on any partial/interleaved line
            self.assertEqual(len(events), 2 * n)
            seqs = [e["seq"] for e in events]
            self.assertEqual(len(set(seqs)), 2 * n)  # all unique
            self.assertEqual(sorted(seqs), list(range(1, 2 * n + 1)))  # contiguous


class TestFreshVsAppend(unittest.TestCase):
    def test_fresh_truncates_existing(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / ".progress.jsonl"
            ProgressLog(path).start("old")
            self.assertEqual(len(_read(path)), 1)
            fresh = ProgressLog(path, fresh=True)  # should truncate first
            self.assertEqual(_read(path), [])
            fresh.start("new")
            events = _read(path)
            self.assertEqual([e["node"] for e in events], ["new"])
            self.assertEqual(events[0]["seq"], 1)  # seq resets on fresh

    def test_append_preserves_and_keeps_seq_monotonic(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / ".progress.jsonl"
            first = ProgressLog(path)
            first.start("a")
            first.end("a")  # seq 1, 2
            resumed = ProgressLog(path)  # not fresh -> append, seed from max seq
            resumed.start("b")
            events = _read(path)
            self.assertEqual([e["node"] for e in events], ["a", "a", "b"])
            self.assertEqual([e["seq"] for e in events], [1, 2, 3])  # monotonic across resume


class TestEventFields(unittest.TestCase):
    def test_decision_failed_done_emit_declared_fields(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / ".progress.jsonl"
            log = ProgressLog(path)
            log.decision("check", "CONTINUE")
            log.failed("fix", "node 'fix' did not write output")
            log.done(7)
            decision, failed, done = _read(path)
            self.assertEqual((decision["phase"], decision["verdict"]), ("decision", "CONTINUE"))
            self.assertEqual((failed["phase"], failed["node"]), ("failed", "fix"))
            self.assertIn("did not write", failed["error"])
            self.assertEqual((done["phase"], done["steps"]), ("done", 7))

    def test_failed_node_may_be_null(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / ".progress.jsonl"
            log = ProgressLog(path)
            log.failed(None, "parallel group has multiple joins")  # structural abort
            failed = _read(path)[0]
            self.assertIsNone(failed["node"])
            self.assertIn("multiple joins", failed["error"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
