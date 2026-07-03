#!/usr/bin/env python3
"""Deterministic pre-run check for a loop.md (stdlib-only; Python 3.8+).

Catches the ways a loop.md is unrunnable before any session spawns: it doesn't
parse, a loop has no stop-check or no cap, an edge names no artifact, or a node
that runs has no prompt. Mirrors design-first-flow's validate_flow.py contract:
exit 0 + "OK" when runnable, exit 1 + a problem list, exit 2 on usage/read error.
"""
from __future__ import annotations

import sys
from pathlib import Path
from typing import List

sys.path.insert(0, str(Path(__file__).resolve().parent))

from _graph import Graph, LoopParseError, count_mermaid_blocks, parse_loop  # noqa: E402


def check_loop(graph: Graph) -> List[str]:
    """Structural conformance against references/loop-format.md. Empty = runnable."""
    problems: List[str] = []
    for nid, node in graph.nodes.items():
        if graph.out_edges(nid) and not node.prompt:
            problems.append(f"node {nid!r} has outgoing edges but no prompt under ## Prompts")
    for edge in graph.edges:
        if not edge.artifacts and not graph.is_terminal(edge.dst):
            problems.append(f"edge {edge.src} -> {edge.dst} names no artifact")
    if _has_cycle(graph) and not graph.loops:
        problems.append(
            "a loop has no stop-check — put an id{\"... (stop after N)\"} decision node on the cycle"
        )
    for loop in graph.loops:
        if loop.cap < 1:
            problems.append(f"stop-check {loop.stop_check!r} is missing a '(stop after N)' cap")
        if loop.exit_edge is None:
            problems.append(f"stop-check {loop.stop_check!r} has no exit edge — the loop can never leave")
    loop_gates = {loop.stop_check for loop in graph.loops}
    for nid, node in graph.nodes.items():
        outs = graph.out_edges(nid)
        if node.kind != "decision" or len(outs) <= 1 or nid in loop_gates:
            continue
        groups = {graph.nodes[e.dst].group for e in outs}
        same_group_fan = len(groups) == 1 and None not in groups
        if not same_group_fan and not all(e.guard for e in outs):
            problems.append(
                f"decision {nid!r} branches to multiple targets but its edges carry no guard "
                "(e.g. |yes: file.md|) to route by, and it is not a loop"
            )
    return problems


def _has_cycle(graph: Graph) -> bool:
    white, gray, black = 0, 1, 2
    color = {nid: white for nid in graph.nodes}

    def visit(nid: str) -> bool:
        color[nid] = gray
        for edge in graph.out_edges(nid):
            nxt = color.get(edge.dst, white)
            if nxt == gray:
                return True
            if nxt == white and visit(edge.dst):
                return True
        color[nid] = black
        return False

    return any(color[nid] == white and visit(nid) for nid in list(graph.nodes))


def main(argv: List[str]) -> int:
    if len(argv) != 2:
        print("usage: validate_loop.py <path/to/loop.md>", file=sys.stderr)
        return 2
    path = Path(argv[1])
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as e:
        print(f"cannot read {path}: {e}", file=sys.stderr)
        return 2
    blocks = count_mermaid_blocks(text)
    if blocks > 1:
        print(f"FAIL: {path} has {blocks} ```mermaid blocks; expected exactly 1", file=sys.stderr)
        return 1
    try:
        graph = parse_loop(text)
    except LoopParseError as e:
        print(f"FAIL: {path} does not parse: {e}", file=sys.stderr)
        return 1
    problems = check_loop(graph)
    if problems:
        print(f"FAIL: {len(problems)} problem(s) in {path}:", file=sys.stderr)
        for problem in problems:
            print("  - " + problem, file=sys.stderr)
        return 1
    print("OK")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
