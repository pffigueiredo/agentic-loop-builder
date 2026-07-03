#!/usr/bin/env python3
"""Tests for the viewer's pure core — fold and render (stdlib unittest; python3.8+).

These are the I/O-free heart of the viewer (U3): given a list of progress events,
`fold` produces a view state and `render` produces the lines a poll loop would
paint. The poll/TTY shell (U4) is smoke-verified, not unit-tested.
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from view_loop import fold, render, read_events, resolve_run_dir, _paint  # noqa: E402

_seq = 0


def ev(phase, **kw):
    """Build one progress event dict with an auto-incrementing seq and a stub t."""
    global _seq
    _seq += 1
    return {"seq": _seq, "phase": phase, "t": kw.pop("t", 1000.0 + _seq), **kw}


def start(node, t, iter=None, cap=None, group=None):
    return ev("start", node=node, group=group, iter=iter, cap=cap, t=t)


class TestFold(unittest.TestCase):
    def test_start_no_end_is_running(self):
        vs = fold([start("a", t=100.0)])
        self.assertIn("a", vs.running)

    def test_end_clears_running(self):
        vs = fold([start("a", t=100.0), ev("end", node="a")])
        self.assertNotIn("a", vs.running)

    def test_pairing_relaunch_still_running(self):  # KTD2 pairing
        # ran twice cleanly, launched a third time and still running -> running once.
        events = [
            start("a", t=1.0), ev("end", node="a"),
            start("a", t=2.0), ev("end", node="a"),
            start("a", t=3.0),
        ]
        vs = fold(events)
        self.assertIn("a", vs.running)
        self.assertEqual(vs.running["a"].start_t, 3.0)  # tracks the latest unpaired start

    def test_last_decision_is_most_recent(self):
        vs = fold([ev("decision", node="check", verdict="CONTINUE"),
                   ev("decision", node="check", verdict="STOP")])
        self.assertEqual((vs.last_decision.node, vs.last_decision.verdict), ("check", "STOP"))

    def test_done_and_failed_set_terminal(self):
        self.assertEqual(fold([ev("done", steps=4)]).terminal.kind, "done")
        self.assertEqual(fold([ev("failed", node="fix", error="boom")]).terminal.kind, "failed")


class TestRenderRunning(unittest.TestCase):
    def test_ae1_single_node_elapsed(self):  # AE1
        vs = fold([start("review", t=100.0)])
        lines = render(vs, now=180.0, frame="*")  # 80s elapsed
        self.assertEqual(len(lines), 1)
        self.assertIn("review", lines[0])
        self.assertIn("1:20", lines[0])
        self.assertIn("*", lines[0])  # the supplied spinner frame

    def test_ae3_three_running_lines(self):  # AE3 / R8
        vs = fold([start("a1", t=1.0), start("a2", t=1.0), start("a3", t=1.0)])
        running = [ln for ln in render(vs, now=2.0, frame="*")
                   if any(m in ln for m in ("a1", "a2", "a3"))]
        self.assertEqual(len(running), 3)

    def test_ae2_decision_line_with_running(self):  # AE2 / R7
        events = [start("check", t=1.0), ev("end", node="check"),
                  ev("decision", node="check", verdict="CONTINUE"),
                  start("fix", t=2.0)]
        lines = render(fold(events), now=3.0, frame="*")
        joined = "\n".join(lines)
        self.assertIn("fix", joined)                    # fix shown running
        self.assertIn("check", joined)                  # decision line names check
        self.assertIn("CONTINUE", joined)
        self.assertTrue(any("check" in ln and "CONTINUE" in ln for ln in lines))

    def test_ae4_iter_shown_against_cap(self):  # AE4
        self.assertTrue(any("iter 3/5" in ln
                            for ln in render(fold([start("fix", t=1.0, iter=3, cap=5)]),
                                             now=2.0, frame="*")))
        self.assertTrue(any("iter 1/5" in ln
                            for ln in render(fold([start("fix", t=1.0, iter=1, cap=5)]),
                                             now=2.0, frame="*")))

    def test_ae4_null_iter_omits_segment(self):  # AE4
        lines = render(fold([start("a", t=1.0, iter=None, cap=None)]), now=2.0, frame="*")
        self.assertNotIn("iter", "\n".join(lines))


class TestRenderTerminal(unittest.TestCase):
    def test_ae5_done_summary_no_spinner(self):  # AE5 / R9
        lines = render(fold([ev("done", steps=8)]), now=1.0, frame="*")
        joined = "\n".join(lines)
        self.assertIn("8", joined)
        self.assertNotIn("*", joined)  # no spinner frame in a terminal summary

    def test_failed_with_node(self):  # R9 crash arm
        lines = render(fold([ev("failed", node="fix", error="did not write output.md")]),
                       now=1.0, frame="*")
        joined = "\n".join(lines)
        self.assertIn("fix", joined)
        self.assertIn("did not write", joined)
        self.assertNotIn("*", joined)

    def test_failed_null_node_structural(self):  # R9 crash arm — structural abort
        lines = render(fold([ev("failed", node=None, error="multiple joins")]),
                       now=1.0, frame="*")
        joined = "\n".join(lines)
        self.assertIn("multiple joins", joined)
        self.assertNotIn("*", joined)

    def test_terminal_beats_stale_running(self):
        # a start with no end, then a done -> terminal wins, no spinner line.
        lines = render(fold([start("a", t=1.0), ev("done", steps=1)]), now=2.0, frame="*")
        self.assertNotIn("*", "\n".join(lines))


class TestReadEvents(unittest.TestCase):
    def test_missing_log_is_empty(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(read_events(Path(tmp) / "nope.jsonl"), [])

    def test_trailing_partial_line_skipped(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / ".progress.jsonl"
            # Two complete events then a truncated final line (a killed writer).
            log.write_text('{"seq": 1, "phase": "start", "node": "a", "t": 1.0}\n'
                           '{"seq": 2, "phase": "end", "node": "a", "t": 2.0}\n'
                           '{"seq": 3, "phase": "sta')
            events = read_events(log)
            self.assertEqual([e["phase"] for e in events], ["start", "end"])  # partial ignored

    def test_reads_complete_log(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / ".progress.jsonl"
            log.write_text('{"seq": 1, "phase": "done", "steps": 3, "t": 1.0}\n')
            self.assertEqual(read_events(log)[0]["phase"], "done")


class TestResolveRunDir(unittest.TestCase):
    def test_explicit_run_dir_used_directly(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(resolve_run_dir(loop=None, run_dir=tmp), Path(tmp))

    def test_loop_path_resolves_to_default_run_dir(self):
        import tempfile
        from run_loop import _default_run_dir
        with tempfile.TemporaryDirectory() as tmp:
            loop = Path(tmp) / "my.md"
            loop.write_text("# x")
            self.assertEqual(resolve_run_dir(loop=str(loop), run_dir=None),
                             _default_run_dir(loop))


class TestPaint(unittest.TestCase):
    def _capture(self, lines, prev_count, is_tty):
        import io
        buf, old = io.StringIO(), sys.stdout
        sys.stdout = buf
        try:
            drawn = _paint(lines, prev_count, is_tty)
        finally:
            sys.stdout = old
        return buf.getvalue(), drawn

    def test_tty_shrinking_block_clears_leftover_rows(self):
        # Repainting a shorter block must erase to end-of-screen so a finished
        # parallel group's extra lines don't linger.
        out, drawn = self._capture(["done — 1 node run(s)"], prev_count=3, is_tty=True)
        self.assertEqual(drawn, 1)
        self.assertIn("\x1b[3A", out)   # moved up over the previous 3-line block
        self.assertIn("\x1b[0J", out)   # cleared leftover rows below

    def test_offtty_emits_no_ansi(self):
        out, _ = self._capture(["running: a"], prev_count=2, is_tty=False)
        self.assertNotIn("\x1b[", out)


class TestTerminalExitTick(unittest.TestCase):
    def test_log_ending_in_done_folds_terminal(self):
        # Drives fold on a real log ending in `done`; the poll loop uses exactly
        # this signal to stop spinning (the sleep loop itself is smoke-verified).
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / ".progress.jsonl"
            log.write_text('{"seq": 1, "phase": "start", "node": "a", "iter": null, "cap": null, "t": 1.0}\n'
                           '{"seq": 2, "phase": "end", "node": "a", "t": 2.0}\n'
                           '{"seq": 3, "phase": "done", "steps": 1, "t": 3.0}\n')
            vs = fold(read_events(log))
            self.assertIsNotNone(vs.terminal)
            self.assertEqual(vs.terminal.kind, "done")
            self.assertNotIn("*", "\n".join(render(vs, now=9.0, frame="*")))  # no spinner


if __name__ == "__main__":
    unittest.main(verbosity=2)
