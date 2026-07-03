#!/usr/bin/env python3
"""Append-only progress event log for a loop run.

The run driver records what it is doing — which node started, when it ended, what
a decision node decided — as one JSON object per line in ``.progress.jsonl``
inside the run folder, alongside the unchanged ``.state.json`` control state. A
separate viewer (``view_loop.py``) reads this log to animate live progress; the
two processes share only the file.

The log is a stream of *events*, not a snapshot: "currently running" is a
``start`` with no later ``end``/``failed`` (see ``view_loop.fold``). Recording
events rather than rewriting a status blob is what lets parallel-group members
each append a start concurrently — one line under one lock never races, whereas
concurrent whole-file rewrites would.

Every event carries a monotonic ``seq`` (assigned under the lock) and ``t``
(epoch seconds). ``seq`` is seeded from the highest ``seq`` already in the file so
it stays monotonic across a resume; ``fresh`` truncates the log to honor
``run --fresh``. New file, additive to the run folder — ``.state.json`` is
untouched.

Stdlib-only; Python 3.8+.
"""
from __future__ import annotations

import json
import threading
import time
from pathlib import Path
from typing import Optional


class ProgressLog:
    """Thread-safe, append-only writer for a run's ``.progress.jsonl``.

    Each method builds one schema event, stamps it with the next ``seq`` and the
    current time, and appends a single line — all under one lock, so a parallel
    group's members can record concurrently without interleaving.
    """

    def __init__(self, path, fresh: bool = False):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        if fresh:
            self.path.write_text("", encoding="utf-8")  # drop a prior run's log
            self._seq = 0
        else:
            self._seq = _max_seq(self.path)  # keep seq monotonic across a resume

    def start(self, node: str, group: Optional[str] = None,
              iter: Optional[int] = None, cap: Optional[int] = None) -> None:
        """Record that ``node`` launched — written before the blocking call (R1)."""
        self._emit({"phase": "start", "node": node, "group": group,
                    "iter": iter, "cap": cap})

    def end(self, node: str) -> None:
        """Record that ``node``'s session completed and its outputs verified (R2)."""
        self._emit({"phase": "end", "node": node})

    def decision(self, node: str, verdict: str) -> None:
        """Record a decision node's verdict — CONTINUE/STOP or a branch guard (R3)."""
        self._emit({"phase": "decision", "node": node, "verdict": verdict})

    def failed(self, node: Optional[str], error: str) -> None:
        """Record a run-aborting error; ``node`` is the culprit when attributable."""
        self._emit({"phase": "failed", "node": node, "error": error})

    def done(self, steps: int) -> None:
        """Record clean completion after a walk that ran at least one node."""
        self._emit({"phase": "done", "steps": steps})

    def _emit(self, event: dict) -> None:
        with self._lock:
            self._seq += 1
            record = {"seq": self._seq, **event, "t": time.time()}
            line = json.dumps(record) + "\n"
            # Open/flush/close per line so a reader in another process sees each
            # complete event; the lock serializes appends across group threads.
            with open(self.path, "a", encoding="utf-8") as fh:
                fh.write(line)
                fh.flush()


def _max_seq(path: Path) -> int:
    """Highest ``seq`` already recorded, so a resumed run keeps ``seq`` monotonic."""
    if not path.exists():
        return 0
    highest = 0
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            seq = json.loads(line).get("seq")
        except json.JSONDecodeError:
            continue  # tolerate a partial trailing line from a killed run
        if isinstance(seq, int) and seq > highest:
            highest = seq
    return highest
