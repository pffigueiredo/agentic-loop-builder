#!/usr/bin/env python3
"""Live viewer for a loop run — read `.progress.jsonl` and animate progress.

Run in a split pane beside the Claude Code terminal: it reads the run folder the
driver writes and paints a spinner with elapsed time for each currently-running
node, the previous node's decision, and a terminal summary when the run finishes.
The engine records; this viewer only reads (it never touches the run).

The design mirrors the engine's pure-core / thin-shell split: `fold` and
`render` below are deterministic and I/O-free (unit-tested in
`test_view_loop.py`); the poll loop and TTY overwrite in `main` are the thin
shell (smoke-verified). The viewer renders from event fields alone and never
parses the graph — it stays decoupled from `_graph.py`.

Stdlib-only; Python 3.8+.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, List, Optional

# Spinner frames the poll loop cycles. Braille reads as a smooth spinner where the
# font has it; the ASCII set is the fallback for a terminal that renders the
# braille as boxes.
SPINNER_BRAILLE = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"
SPINNER_ASCII = "|/-\\"


# --- view state (what fold produces) -----------------------------------------

@dataclass
class Running:
    start_t: float
    iter: Optional[int] = None
    cap: Optional[int] = None


@dataclass
class Decision:
    node: str
    verdict: str


@dataclass
class Terminal:
    kind: str            # "done" | "failed"
    steps: Optional[int] = None      # done
    node: Optional[str] = None       # failed (may be null for a structural abort)
    error: Optional[str] = None      # failed


@dataclass
class ViewState:
    running: Dict[str, Running] = field(default_factory=dict)
    last_decision: Optional[Decision] = None
    terminal: Optional[Terminal] = None


# --- fold: events -> view state ----------------------------------------------

def fold(events: List[dict]) -> ViewState:
    """Collapse the append-only event stream into the current view state.

    A node is running iff its latest `start` has no later `end`/`failed`. An `end`
    pairs with that node's latest unpaired start — unambiguous because a node never
    runs concurrently with itself (loop bodies run serially; parallel members are
    distinct ids). The most recent `decision` and any terminal event are tracked.
    """
    vs = ViewState()
    for e in events:
        phase = e.get("phase")
        node = e.get("node")
        if phase == "start":
            vs.running[node] = Running(start_t=e["t"], iter=e.get("iter"), cap=e.get("cap"))
        elif phase == "end":
            vs.running.pop(node, None)
        elif phase == "decision":
            vs.last_decision = Decision(node=node, verdict=e.get("verdict", ""))
        elif phase == "failed":
            vs.running.pop(node, None)
            vs.terminal = Terminal(kind="failed", node=node, error=e.get("error", ""))
        elif phase == "done":
            vs.terminal = Terminal(kind="done", steps=e.get("steps"))
    return vs


# --- render: view state -> lines ---------------------------------------------

def _elapsed(seconds: float) -> str:
    """Format elapsed seconds as M:SS (e.g. 80 -> '1:20')."""
    total = int(seconds)
    return f"{total // 60}:{total % 60:02d}"


def render(view_state: ViewState, now: float, frame: str) -> List[str]:
    """Render the view state to display lines.

    On a terminal event, return only the summary (R9) — no spinner. Otherwise one
    line per running node (R8): ``<frame> <node> [iter i/cap] M:SS``, with the
    ``iter`` segment omitted when null; plus a trailing decision line
    ``<node> → <verdict>`` when a decision has been recorded (R7). ``frame`` is the
    caller-supplied spinner glyph, so this stays pure — no clock, no global state.
    """
    term = view_state.terminal
    if term is not None:
        if term.kind == "done":
            return [f"done — {term.steps} node run(s)"]
        if term.node:
            return [f"failed at {term.node}: {term.error}"]
        return [f"failed: {term.error}"]

    lines: List[str] = []
    for node, r in view_state.running.items():
        iter_seg = f" iter {r.iter}/{r.cap}" if r.iter is not None else ""
        lines.append(f"{frame} {node}{iter_seg} {_elapsed(now - r.start_t)}")
    if not lines:
        lines.append(f"{frame} waiting for a node to start…")
    if view_state.last_decision is not None:
        d = view_state.last_decision
        lines.append(f"{d.node} → {d.verdict}")
    return lines


# --- I/O shell: read, resolve, poll, paint -----------------------------------

def read_events(log_path) -> List[dict]:
    """Read the whole progress log into events, tolerant of an in-progress writer.

    The log is re-read whole each tick (a run is dozens of lines), so a `--fresh`
    truncation needs no offset bookkeeping. A missing file yields no events (the
    run has not started); a trailing partial line — a writer mid-append or a
    killed process — is skipped rather than crashing the viewer.
    """
    path = Path(log_path)
    if not path.exists():
        return []
    events = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            events.append(json.loads(line))
        except json.JSONDecodeError:
            continue  # a partial trailing line from an in-flight append
    return events


def resolve_run_dir(loop: Optional[str], run_dir: Optional[str]) -> Path:
    """Resolve the run folder: an explicit --run-dir wins; else derive it from the loop path.

    The loop-path case reuses `run_loop._default_run_dir` so there is one source of
    truth for the run-dir convention.
    """
    if run_dir:
        return Path(run_dir)
    if loop:
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from run_loop import _default_run_dir  # noqa: E402
        return _default_run_dir(Path(loop))
    raise ValueError("need a loop path or --run-dir")


def _paint(lines: List[str], prev_count: int, is_tty: bool) -> int:
    """Draw ``lines``, overwriting the previous block in place on a TTY.

    On a TTY, move the cursor up over the previous block and clear each line so the
    spinner animates in one spot. Off a TTY (piped/redirected) there is no cursor
    control, so the caller prints milestones as plain lines instead — this just
    writes them. Returns the number of lines drawn, for the next overwrite.
    """
    if is_tty and prev_count:
        sys.stdout.write(f"\x1b[{prev_count}A")  # cursor up over the previous block
    for line in lines:
        if is_tty:
            sys.stdout.write("\x1b[2K")  # clear the whole line before repainting
        sys.stdout.write(line + "\n")
    if is_tty:
        # When this block is shorter than the last (a parallel group finishing, or a
        # terminal summary replacing several spinner lines), erase the leftover rows
        # below so no stale line lingers.
        sys.stdout.write("\x1b[0J")
    sys.stdout.flush()
    return len(lines)


def _spinner(is_tty: bool) -> str:
    # Braille animates smoothly on a modern terminal; fall back to ASCII when
    # output is not a TTY (it won't animate anyway) to keep piped logs clean.
    return SPINNER_BRAILLE if is_tty else SPINNER_ASCII


def _run_viewer(log_path: Path, interval_s: float, is_tty: bool,
                now_fn=time.time, sleep_fn=time.sleep) -> int:
    """Poll the log on a fixed tick, painting until a terminal event; then exit.

    Off a TTY, print only milestone changes (new running node, new decision,
    terminal) as plain lines so piped output still shows progress without a
    cursor. `now_fn`/`sleep_fn` are injectable for testing.
    """
    frames = _spinner(is_tty)
    tick = 0
    prev_count = 0
    seen_milestones: set = set()
    while True:
        events = read_events(log_path)
        vs = fold(events)
        frame = frames[tick % len(frames)]
        lines = render(vs, now=now_fn(), frame=frame)
        if is_tty:
            prev_count = _paint(lines, prev_count, is_tty)
        else:
            for ln in _milestones(vs):
                if ln not in seen_milestones:
                    seen_milestones.add(ln)
                    _paint([ln], 0, is_tty)
        if vs.terminal is not None:
            if not is_tty:  # ensure the summary line is emitted off-TTY
                _paint(render(vs, now=now_fn(), frame=frame), 0, is_tty)
            return 0
        tick += 1
        sleep_fn(interval_s)


def _milestones(vs: ViewState) -> List[str]:
    """Plain milestone lines for off-TTY output: running set, last decision, terminal."""
    out = [f"running: {node}" for node in vs.running]
    if vs.last_decision is not None:
        out.append(f"{vs.last_decision.node} → {vs.last_decision.verdict}")
    return out


def main(argv: List[str]) -> int:
    parser = argparse.ArgumentParser(
        description="Live viewer for a loop run — spinner + elapsed time per running node."
    )
    parser.add_argument("loop", nargs="?", help="path to the loop.md (resolves the default run folder)")
    parser.add_argument("--run-dir", help="run folder to read (default: derived from the loop path)")
    parser.add_argument("--interval", type=int, default=250, help="poll interval in ms (default 250)")
    args = parser.parse_args(argv[1:])
    if not args.loop and not args.run_dir:
        parser.error("provide a loop path or --run-dir")
    run_dir = resolve_run_dir(args.loop, args.run_dir)
    log_path = run_dir / ".progress.jsonl"
    is_tty = sys.stdout.isatty()
    try:
        return _run_viewer(log_path, args.interval / 1000.0, is_tty)
    except KeyboardInterrupt:
        return 0  # the viewer is read-only; stopping it never affects the run


if __name__ == "__main__":
    sys.exit(main(sys.argv))
