#!/usr/bin/env python3
"""Run a loop.md: walk the graph, one fresh `claude -p` session per node.

The driver is deterministic — it parses the graph, walks nodes, threads
artifacts through a disk run folder, runs parallel groups concurrently, and
counts loop iterations against the cap. The model runs only inside each node's
session. Control flow (which node next, when to stop a loop) never depends on
the model remembering anything.

Session spawning goes through an injectable launcher so the walk is testable
without spending tokens: tests pass a fake launcher; `--dry-run` walks and prints
the plan without spawning; real runs use the `claude -p` launcher below.

Stdlib-only; Python 3.8+. Format: references/loop-format.md.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Dict, List, Optional, Tuple

sys.path.insert(0, str(Path(__file__).resolve().parent))

from _graph import Edge, Graph, Loop, Node, _reaches, parse_loop  # noqa: E402
from progress_log import ProgressLog  # noqa: E402

_MAX_PARALLEL = 4
_GROUP_PREFIX = "GROUP:"


class RunError(Exception):
    """A node failed or produced no declared output; the run aborts."""


@dataclass
class LaunchSpec:
    node_id: str
    prompt: str
    run_dir: Path
    input_paths: List[Path]
    output_paths: List[Path]
    resume_session_id: Optional[str] = None


@dataclass
class LaunchResult:
    result_text: str = ""
    session_id: str = ""


Launcher = Callable[[LaunchSpec], LaunchResult]
_VERDICT_RE = re.compile(r"\b(continue|stop)\b", re.IGNORECASE)


# --- artifact / node helpers -------------------------------------------------

def _edge_artifacts(edges: List[Edge]) -> List[str]:
    seen: Dict[str, None] = {}
    for edge in edges:
        for art in edge.artifacts:
            seen.setdefault(art, None)
    return list(seen)


def _existing_inputs(graph: Graph, node: Node, run_dir: Path) -> List[Path]:
    return [run_dir / a for a in _edge_artifacts(graph.in_edges(node.id)) if (run_dir / a).exists()]


def _expected_new_outputs(graph: Graph, node: Node) -> List[str]:
    """Artifacts the node must create — on its out-edges, not already inputs."""
    ins = set(_edge_artifacts(graph.in_edges(node.id)))
    return [a for a in _edge_artifacts(graph.out_edges(node.id)) if a not in ins]


def _loop_for(graph: Graph, node_id: str) -> Optional[Loop]:
    return next((lp for lp in graph.loops if lp.stop_check == node_id), None)


def _loop_membership(graph: Graph) -> Dict[str, Loop]:
    """Map each node that sits inside a loop to that Loop.

    A node is on the loop's cycle if the continue edge's target reaches it and it
    reaches the stop-check — the same reachability `_derive_loops` uses to tell a
    continue edge from an exit edge. The viewer shows `iter i/cap` only for these
    nodes; non-members map to nothing and record null iter/cap.
    """
    membership: Dict[str, Loop] = {}
    for lp in graph.loops:
        entry = lp.continue_edge.dst
        for nid in graph.nodes:
            if _reaches(graph, entry, nid) and _reaches(graph, nid, lp.stop_check):
                membership.setdefault(nid, lp)
    return membership


def _verdict(text: str) -> str:
    found = [m.upper() for m in _VERDICT_RE.findall(text)]
    return found[-1] if found else "STOP"  # default STOP — never loop forever


def _resume_session(graph: Graph, node: Node, sessions: Dict[str, str]) -> Optional[str]:
    if not node.shared:
        return None
    preds = graph.in_edges(node.id)
    return sessions.get(preds[0].src) if preds else None


def _members(graph: Graph, group: str) -> List[str]:
    return graph.groups.get(group, [])


def _group_join(graph: Graph, member_ids: List[str]) -> Optional[str]:
    members = set(member_ids)
    dsts = {e.dst for m in member_ids for e in graph.out_edges(m)} - members
    if len(dsts) > 1:
        raise RunError(f"parallel group {member_ids} has multiple joins {sorted(dsts)}; v1 supports one")
    return next(iter(dsts)) if dsts else None


def _entry(graph: Graph) -> Optional[str]:
    sources = [nid for nid in graph.nodes if not graph.in_edges(nid)]
    start = sources[0] if sources else next(iter(graph.nodes), None)
    if start is None:
        return None
    group = graph.nodes[start].group
    return f"{_GROUP_PREFIX}{group}" if group else start


def _next_node(
    graph: Graph, node: Node, result_text: str, state: dict
) -> Tuple[Optional[str], Optional[str]]:
    """Return ``(next cursor, decision verdict)``.

    ``verdict`` is the decision this node made — the loop stop-check's
    ``CONTINUE``/``STOP``, or a forward branch's chosen guard word — for the walk
    to record; it is ``None`` for plain routing (single edge, group entry) so no
    decision event is emitted. Routing is otherwise unchanged.
    """
    loop = _loop_for(graph, node.id)
    if loop is not None:
        verdict = _verdict(result_text)
        count = state["iters"].get(node.id, 0)
        if verdict == "CONTINUE" and count < loop.cap:
            state["iters"][node.id] = count + 1
            return _maybe_group(graph, loop.continue_edge.dst, state), verdict
        exit_dst = _maybe_group(graph, loop.exit_edge.dst, state) if loop.exit_edge else None
        return exit_dst, verdict
    outs = graph.out_edges(node.id)
    if not outs:
        return None, None
    if len(outs) == 1:
        return _maybe_group(graph, outs[0].dst, state), None
    if node.kind == "decision" and any(e.guard for e in outs):
        return _branch_next(graph, outs, result_text, state)
    groups = {graph.nodes[e.dst].group for e in outs}
    if len(groups) == 1 and None not in groups:
        return _maybe_group(graph, outs[0].dst, state), None
    raise RunError(
        f"node {node.id!r} has {len(outs)} outgoing edges to different targets; "
        "multi-way branching is not supported in v1 (only loops, parallel groups, "
        "and guarded decision branches)"
    )


def _branch_next(
    graph: Graph, outs: List[Edge], result_text: str, state: dict
) -> Tuple[Optional[str], str]:
    """Route a forward-branching decision node by matching its spoken verdict to an out-edge guard.

    The node ends its reply with a branch word (`yes`/`no`/...) matching one of its out-edge
    guards. Same fail-safe as the loop stop-check: an unrecognized verdict takes a branch that
    ends the run (a terminal target) if there is one, else the first edge — never a wrong review.
    Edges sharing the chosen guard fan into one parallel group via `_maybe_group`.

    Returns the chosen guard word as the decision verdict; when the fail-safe edge carries no
    guard, returns the sentinel ``"fallback"`` so the recorded decision is never empty.
    """
    guards = {e.guard.lower() for e in outs if e.guard}
    spoken = [w for w in re.findall(r"[a-z][\w-]*", result_text.lower()) if w in guards]
    if spoken:
        chosen = [e for e in outs if e.guard and e.guard.lower() == spoken[-1]]
    else:
        chosen = [e for e in outs if graph.is_terminal(e.dst)] or outs[:1]
    verdict = chosen[0].guard.lower() if chosen[0].guard else "fallback"
    return _maybe_group(graph, chosen[0].dst, state), verdict


def _maybe_group(graph: Graph, node_id: Optional[str], state: dict) -> Optional[str]:
    """Route into a parallel group when the next node belongs to one."""
    if node_id is None:
        return None
    group = graph.nodes[node_id].group
    if group and group not in state["groups_done"]:
        return f"{_GROUP_PREFIX}{group}"
    return node_id


# --- run-folder state --------------------------------------------------------

def _default_run_dir(loop_path: Path) -> Path:
    return loop_path.resolve().parent / ".loop-builder" / loop_path.stem


def _state_path(run_dir: Path) -> Path:
    return run_dir / ".state.json"


def _load_state(run_dir: Path, graph: Graph, fresh: bool) -> dict:
    path = _state_path(run_dir)
    if not fresh and path.exists():
        state = json.loads(path.read_text())
        state.setdefault("groups_done", [])
        return state
    return {"cursor": _entry(graph), "iters": {}, "sessions": {}, "steps": [], "groups_done": []}


def _save_state(run_dir: Path, state: dict) -> None:
    _state_path(run_dir).write_text(json.dumps(state, indent=2))


# --- launcher ----------------------------------------------------------------

def real_launcher(spec: LaunchSpec) -> LaunchResult:
    """Spawn a real `claude -p` session for one node. Not exercised by unit tests."""
    lines = [spec.prompt, "", f"Artifacts for this run live in: {spec.run_dir}."]
    if spec.input_paths:
        lines.append("Read these input files: " + ", ".join(str(p) for p in spec.input_paths) + ".")
    if spec.output_paths:
        lines.append("Write your output to these file(s): " + ", ".join(str(p) for p in spec.output_paths) + ".")
    prompt = "\n".join(lines)
    cli = os.environ.get("LOOP_BUILDER_CLI", "claude")
    cmd = [cli, "-p", prompt, "--output-format", "json"]
    if spec.resume_session_id:
        cmd += ["--resume", spec.resume_session_id]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RunError(f"`{cli} -p` failed for node {spec.node_id!r}: {proc.stderr[:500]}")
    try:
        data = json.loads(proc.stdout)
    except json.JSONDecodeError as e:
        raise RunError(f"node {spec.node_id!r}: could not parse `{cli} -p` JSON output: {e}")
    return LaunchResult(result_text=data.get("result", ""), session_id=data.get("session_id", ""))


# --- plan (dry-run) ----------------------------------------------------------

def plan(graph: Graph) -> List[dict]:
    rows = []
    for nid, node in graph.nodes.items():
        if graph.is_terminal(nid):
            rows.append({"node": nid, "kind": "terminal", "desc": node.description,
                         "reads": [], "writes": [], "session": "-", "group": None})
            continue
        rows.append({
            "node": nid,
            "kind": node.kind,
            "desc": node.description,
            "reads": _edge_artifacts(graph.in_edges(nid)),
            "writes": _expected_new_outputs(graph, node),
            "session": "shared" if node.shared else "fresh",
            "group": node.group,
        })
    return rows


def _print_plan(graph: Graph, run_dir: Path) -> dict:
    rows = plan(graph)
    print(f"DRY RUN — {graph.title or 'loop'} (no sessions spawned)")
    print(f"run folder: {run_dir}")
    print(f"entry: {_entry(graph)}")
    for r in rows:
        reads = ", ".join(r["reads"]) or "-"
        writes = ", ".join(r["writes"]) or "-"
        grp = f" group:{r['group']}" if r["group"] else ""
        desc = f" — {r['desc']}" if r.get("desc") else ""
        print(f"  - {r['node']} [{r['kind']}/{r['session']}{grp}]{desc}  reads: {reads}  writes: {writes}")
    for lp in graph.loops:
        exit_dst = lp.exit_edge.dst if lp.exit_edge else "(none)"
        cont_g = f" [{lp.continue_edge.guard}]" if lp.continue_edge.guard else ""
        exit_g = f" [{lp.exit_edge.guard}]" if lp.exit_edge and lp.exit_edge.guard else ""
        print(f"  loop @ {lp.stop_check}: continue{cont_g} -> {lp.continue_edge.dst}, exit{exit_g} -> {exit_dst}, cap {lp.cap}")
    loop_gates = {lp.stop_check for lp in graph.loops}
    for nid, node in graph.nodes.items():
        if node.kind == "decision" and nid not in loop_gates:
            branches = [e for e in graph.out_edges(nid) if e.guard]
            if branches:
                routes = ", ".join(f"{e.guard} -> {e.dst}" for e in branches)
                print(f"  branch @ {nid}: {routes}")
    for name, member_ids in graph.groups.items():
        print(f"  parallel group {name}: {', '.join(member_ids)}")
    return {"plan": rows, "run_dir": str(run_dir)}


# --- the walk ----------------------------------------------------------------

def _run_node(
    graph: Graph, node: Node, run_dir: Path, launcher: Launcher, sessions: Dict[str, str],
    recorder: Optional[ProgressLog] = None, iter: Optional[int] = None, cap: Optional[int] = None,
) -> Tuple[str, str, str]:
    """Launch one node; verify its declared outputs. Returns (id, session_id, result_text).

    ``iter``/``cap`` are precomputed by the caller (never read from shared mutable
    state here, so a group's worker threads don't race) and recorded on the
    ``start`` event. Called from a group's worker thread for parallel members, so
    each member records its own start/end (R4).
    """
    new_outputs = _expected_new_outputs(graph, node)
    spec = LaunchSpec(
        node_id=node.id,
        prompt=node.prompt or "",
        run_dir=run_dir,
        input_paths=_existing_inputs(graph, node, run_dir),
        output_paths=[run_dir / o for o in new_outputs],
        resume_session_id=_resume_session(graph, node, sessions),
    )
    if recorder is not None:
        recorder.start(node.id, group=node.group, iter=iter, cap=cap)  # before the blocking call (R1)
    result = launcher(spec)
    missing = [o for o in new_outputs if not (run_dir / o).exists()]
    if missing:
        raise RunError(f"node {node.id!r} did not write expected output(s): {missing}")
    if recorder is not None:
        recorder.end(node.id)  # outputs verified (R2)
    return node.id, result.session_id, result.result_text


def _run_group(
    graph: Graph, members: List[Node], run_dir: Path, launcher: Launcher, sessions: Dict[str, str],
    recorder: Optional[ProgressLog] = None, iters: Optional[Dict[str, int]] = None,
    caps: Optional[Dict[str, int]] = None,
) -> List[Tuple[str, str, str]]:
    """Run a parallel group's members concurrently; abort if any fails.

    ``iters``/``caps`` map each member id to its precomputed loop position, passed
    through so each worker records its own start with the right iteration.
    """
    iters = iters or {}
    caps = caps or {}
    if len(members) == 1:
        m = members[0]
        return [_run_node(graph, m, run_dir, launcher, sessions,
                          recorder, iters.get(m.id), caps.get(m.id))]
    snapshot = dict(sessions)
    with ThreadPoolExecutor(max_workers=min(len(members), _MAX_PARALLEL)) as pool:
        futures = [pool.submit(_run_node, graph, m, run_dir, launcher, snapshot,
                               recorder, iters.get(m.id), caps.get(m.id)) for m in members]
        return [f.result() for f in futures]  # re-raises a worker's RunError


def run(
    loop_path,
    run_dir=None,
    launcher: Optional[Launcher] = None,
    dry_run: bool = False,
    fresh: bool = False,
) -> dict:
    loop_path = Path(loop_path)
    graph = parse_loop(loop_path.read_text(encoding="utf-8"))
    run_dir = Path(run_dir) if run_dir else _default_run_dir(loop_path)

    if dry_run:
        return _print_plan(graph, run_dir)

    launcher = launcher or real_launcher
    run_dir.mkdir(parents=True, exist_ok=True)
    state = _load_state(run_dir, graph, fresh)

    recorder = ProgressLog(run_dir / ".progress.jsonl", fresh=fresh)
    loop_of = _loop_membership(graph)
    # Per-node launch count for the current invocation. `iter` on a start event is
    # a node's own launch count (see the iteration convention in the plan), not
    # `state["iters"]` — that counter is keyed on the stop-check and would mislabel
    # continue-edge nodes.
    launch_counts: Dict[str, int] = {}
    ran_any = False
    # The node the walk is currently launching, for attributing a `failed` event.
    # None during a group step and during routing, where an abort is structural
    # rather than one node's fault (the RunError message still names the node).
    current_node: Optional[str] = None

    def _position(node_id: str) -> Tuple[Optional[int], Optional[int]]:
        launch_counts[node_id] = launch_counts.get(node_id, 0) + 1
        lp = loop_of.get(node_id)
        return (launch_counts[node_id], lp.cap) if lp else (None, None)

    try:
        while state["cursor"] is not None:
            cur = state["cursor"]
            if isinstance(cur, str) and cur.startswith(_GROUP_PREFIX):
                name = cur[len(_GROUP_PREFIX):]
                members = [graph.nodes[m] for m in _members(graph, name)]
                iters, caps = {}, {}
                for m in members:
                    it, cp = _position(m.id)
                    if it is not None:
                        iters[m.id], caps[m.id] = it, cp
                current_node = None  # a group abort is structural, not one member's
                ran_any = True
                for nid, sid, _text in _run_group(
                    graph, members, run_dir, launcher, state["sessions"], recorder, iters, caps
                ):
                    state["sessions"][nid] = sid
                    state["steps"].append(nid)
                if name not in state["groups_done"]:
                    state["groups_done"].append(name)
                join = _group_join(graph, [m.id for m in members])
                state["cursor"] = _maybe_group(graph, join, state) if join else None
                _save_state(run_dir, state)
                continue

            if graph.is_terminal(cur):
                state["cursor"] = None
                _save_state(run_dir, state)
                break

            node = graph.nodes[cur]
            it, cp = _position(node.id)
            current_node = node.id
            ran_any = True
            nid, sid, text = _run_node(
                graph, node, run_dir, launcher, state["sessions"], recorder, it, cp
            )
            current_node = None  # node ran cleanly; a routing abort below is structural
            state["sessions"][nid] = sid
            state["steps"].append(nid)
            next_cursor, verdict = _next_node(graph, node, text, state)
            if verdict is not None:
                recorder.decision(node.id, verdict)
            state["cursor"] = next_cursor
            _save_state(run_dir, state)

        if ran_any:  # clean finish; skip a re-invocation of an already-complete run
            recorder.done(len(state["steps"]))
    except RunError as err:
        recorder.failed(current_node, str(err))  # one terminal event for any abort (KTD4)
        raise

    return {"run_dir": str(run_dir), "steps": state["steps"], "sessions": state["sessions"]}


def main(argv: List[str]) -> int:
    parser = argparse.ArgumentParser(description="Run a loop.md orchestration.")
    parser.add_argument("loop", help="path to the loop.md")
    parser.add_argument("--dry-run", action="store_true", help="walk and print the plan; spawn nothing")
    parser.add_argument("--fresh", action="store_true", help="ignore any saved run state and start over")
    parser.add_argument("--run-dir", help="run folder for artifacts and state (default: alongside the loop)")
    args = parser.parse_args(argv[1:])
    try:
        result = run(args.loop, run_dir=args.run_dir, dry_run=args.dry_run, fresh=args.fresh)
    except (RunError, OSError) as e:
        print(f"FAIL: {e}", file=sys.stderr)
        return 1
    if not args.dry_run:
        print(f"done — {len(result['steps'])} node run(s); artifacts in {result['run_dir']}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
