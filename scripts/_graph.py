#!/usr/bin/env python3
"""Parse a loop.md into an orchestration graph.

This is the single parser the plugin owns; `validate_loop.py` and `run_loop.py`
both build on `parse_loop` so there is one grammar, not three.

It descends from design-first-flow's `_flow.py` Mermaid-flowchart parser, reusing
its skeleton (comment stripping, `flowchart` header, `id["label"]` nodes, `-->`
edge splitting, a parse-error type that lets a half-written file be a no-op). It
extends that skeleton for what loop orchestration needs and `_flow.py` discards:

  * edge labels (`-->|file.md|`) captured as the artifact handoff,
  * decision nodes (`id{"..."}`) as stop-checks, with a `(stop after N)` cap,
  * `subgraph ... end` grouping as parallel blocks,
  * a Markdown front end: pull the fenced ```mermaid block out of loop.md and
    attach each node's prompt from the `## Prompts` section,
  * loop derivation: find back-edges, locate each loop's stop-check, and split
    its outgoing edges into continue (re-enters the loop) and exit.

The format is defined in `references/loop-format.md`.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Tuple


class LoopParseError(Exception):
    """Raised when the text is not a parseable loop.md (truncated / malformed)."""


@dataclass
class Node:
    id: str
    label: str = ""
    description: Optional[str] = None  # light subtitle: the `<br/><i>...</i>` tail of the label
    kind: str = "action"          # "action" | "decision"
    shared: bool = False          # :::shared -> resume predecessor session
    cap: Optional[int] = None     # decision nodes: from "(stop after N)"
    group: Optional[str] = None   # subgraph name (parallel group)
    prompt: Optional[str] = None  # body of the matching `### id` under ## Prompts


@dataclass
class Edge:
    src: str
    dst: str
    artifacts: List[str] = field(default_factory=list)  # from |a.md, b.md|
    guard: Optional[str] = None   # cosmetic branch label from |yes: a.md| — shown, not routed on


@dataclass
class Loop:
    stop_check: str       # decision node id gating the loop
    cap: int
    continue_edge: Edge   # followed while verdict is CONTINUE and under the cap
    exit_edge: Edge       # followed on STOP or when the cap is reached


@dataclass
class Graph:
    title: Optional[str] = None
    direction: str = "TD"
    nodes: Dict[str, Node] = field(default_factory=dict)
    edges: List[Edge] = field(default_factory=list)
    groups: Dict[str, List[str]] = field(default_factory=dict)  # subgraph -> node ids
    loops: List[Loop] = field(default_factory=list)

    def out_edges(self, node_id: str) -> List[Edge]:
        return [e for e in self.edges if e.src == node_id]

    def in_edges(self, node_id: str) -> List[Edge]:
        return [e for e in self.edges if e.dst == node_id]

    def is_terminal(self, node_id: str) -> bool:
        """A node with no outgoing edge and no prompt is a terminal sentinel."""
        node = self.nodes.get(node_id)
        return bool(node) and not self.out_edges(node_id) and not node.prompt


# id["label"] with an optional :::class suffix.
_ACTION_RE = re.compile(r'([A-Za-z_]\w*)\["([^"]*)"\](?:\s*:::\s*([A-Za-z_]\w*))?')
# id{"label"} or id{label} — a decision node.
_DECISION_RE = re.compile(r'([A-Za-z_]\w*)\{"?([^"}]*)"?\}')
# Any node declaration, used to strip declarations down to bare ids before edges.
_STRIP_RE = re.compile(
    r'([A-Za-z_]\w*)(?:\["[^"]*"\]|\{"?[^"}]*"?\})(?:\s*:::\s*[A-Za-z_]\w*)?'
)
_EDGE_LABEL_RE = re.compile(r"^\s*\|([^|]*)\|\s*")
# Optional cosmetic guard before the artifacts: `|yes: file.md|`. The guard is a
# bare word (letters/digits/space/_/-/slash, no dot — so it can't be a filename)
# used to label a decision branch on the rendered diagram. The driver ignores it
# and routes structurally; everything after the first colon is the artifact list.
_GUARD_RE = re.compile(r"^\s*([A-Za-z][\w /-]*)\s*:\s*(.*)$")
_LEADING_ID_RE = re.compile(r"\s*([A-Za-z_]\w*)")
_TRAILING_ID_RE = re.compile(r"([A-Za-z_]\w*)\s*$")
_CAP_RE = re.compile(r"stop\s+after\s+(\d+)", re.IGNORECASE)
_MERMAID_RE = re.compile(r"```mermaid[ \t]*\n(.*?)\n```", re.DOTALL)
_BR_RE = re.compile(r"<br\s*/?>", re.IGNORECASE)
_TAG_RE = re.compile(r"<[^>]*>")  # strip any HTML tag, including attributes like <font color='#888'>



def _split_label(raw: str) -> Tuple[str, Optional[str]]:
    """Split a node label into (name, description) on the first <br>.

    A node may carry a light description as a styled second line, e.g.
    `id["Name<br/><i>what it does</i>"]`. The name is the text before the first
    <br>; the description is the rest, with formatting tags stripped.
    """
    if _BR_RE.search(raw):
        head, tail = _BR_RE.split(raw, maxsplit=1)
        desc = _TAG_RE.sub("", tail).strip()
        return _TAG_RE.sub("", head).strip(), (desc or None)
    return _TAG_RE.sub("", raw).strip(), None


def parse_loop(text: str) -> Graph:
    """Parse a loop.md (Markdown + fenced mermaid + ## Prompts) into a Graph."""
    mermaid = _extract_mermaid(text)
    prompts = _extract_prompts(text)
    graph = _parse_mermaid(mermaid)
    for node_id, prompt in prompts.items():
        node = graph.nodes.get(node_id)
        if node is not None:
            node.prompt = prompt
    _derive_loops(graph)
    return graph


def count_mermaid_blocks(text: str) -> int:
    return len(_MERMAID_RE.findall(text))


def _extract_mermaid(text: str) -> str:
    m = _MERMAID_RE.search(text)
    if not m:
        raise LoopParseError("no ```mermaid block found")
    return m.group(1)


def _extract_prompts(text: str) -> Dict[str, str]:
    """Pull `### <id>` bodies out of the `## Prompts` section."""
    prompts: Dict[str, str] = {}
    in_prompts = False
    current: Optional[str] = None
    buf: List[str] = []

    def flush() -> None:
        if current is not None:
            prompts[current] = "\n".join(buf).strip()

    for line in text.splitlines():
        h3 = re.match(r"###\s+(\S+)", line)
        h2 = re.match(r"##\s+(.+)", line) if not h3 else None
        if h2:
            flush()
            current, buf[:] = None, []
            in_prompts = h2.group(1).strip().lower() == "prompts"
            continue
        if in_prompts and h3:
            flush()
            current, buf[:] = h3.group(1).strip(), []
            continue
        if in_prompts and current is not None:
            buf.append(line)
    flush()
    return prompts


def _strip_comment(line: str) -> str:
    idx = line.find("%%")
    return line[:idx] if idx != -1 else line


def _parse_mermaid(body: str) -> Graph:
    graph = Graph()
    saw_header = False
    group_stack: List[str] = []
    for raw in body.splitlines():
        line = _strip_comment(raw).rstrip()
        if line.strip() == "":
            continue
        header = re.match(r"\s*flowchart\s+(TB|TD|BT|RL|LR)\b", line)
        if header:
            graph.direction = header.group(1)
            saw_header = True
            continue
        sub = re.match(r"\s*subgraph\s+(\S+)", line)
        if sub:
            name = sub.group(1).strip().strip('"')
            group_stack.append(name)
            graph.groups.setdefault(name, [])
            continue
        if re.match(r"\s*end\b", line):
            if group_stack:
                group_stack.pop()
            continue
        if re.match(r"\s*(click|style|linkStyle|classDef|direction)\b", line):
            continue
        _read_nodes(line, graph, group_stack[-1] if group_stack else None)
        _read_edges(line, graph)
    if not saw_header:
        raise LoopParseError("no `flowchart` header found — not a flow diagram")
    if not graph.nodes:
        raise LoopParseError("flow has no nodes")
    return graph


def _read_nodes(line: str, graph: Graph, group: Optional[str]) -> None:
    # Process declarations left-to-right so node insertion order matches the
    # diagram — the first-declared node is the run entry.
    matches = [(m.start(), "decision", m) for m in _DECISION_RE.finditer(line)]
    matches += [(m.start(), "action", m) for m in _ACTION_RE.finditer(line)]
    for _, kind, m in sorted(matches, key=lambda t: t[0]):
        nid = m.group(1)
        raw = m.group(2)
        name, desc = _split_label(raw)
        node = graph.nodes.setdefault(nid, Node(id=nid))
        node.label = name
        node.description = desc
        if kind == "decision":
            node.kind = "decision"
            cap = _CAP_RE.search(raw)
            node.cap = int(cap.group(1)) if cap else None
        else:
            # A decision node declared elsewhere on the same line wins its kind.
            if node.kind != "decision":
                node.kind = "action"
            if m.group(3) == "shared":
                node.shared = True
        _assign_group(graph, node, group)


def _assign_group(graph: Graph, node: Node, group: Optional[str]) -> None:
    if group is None:
        return
    node.group = group
    members = graph.groups.setdefault(group, [])
    if node.id not in members:
        members.append(node.id)


def _split_guard(label: str) -> Tuple[Optional[str], str]:
    """Peel an optional `guard: artifacts` prefix off an edge label.

    A guard is a bare word (no dot) that labels a decision branch on the diagram;
    it is cosmetic — routing is structural. Absent a guard-shaped prefix the whole
    label is artifacts, so pre-guard loop.md files parse unchanged.
    """
    m = _GUARD_RE.match(label)
    if m:
        return m.group(1).strip(), m.group(2)
    return None, label


def _read_edges(line: str, graph: Graph) -> None:
    bare = _STRIP_RE.sub(lambda m: m.group(1), line)
    if "-->" not in bare:
        return
    parts = bare.split("-->")
    prev = _trailing_id(parts[0])
    for seg in parts[1:]:
        label_match = _EDGE_LABEL_RE.match(seg)
        if label_match:
            label = label_match.group(1)
            rest = seg[label_match.end():]
        else:
            label, rest = "", seg
        dst = _leading_id(rest)
        if prev and dst:
            guard, artifact_part = _split_guard(label)
            artifacts = [a.strip() for a in artifact_part.split(",") if a.strip()]
            graph.nodes.setdefault(prev, Node(id=prev))
            graph.nodes.setdefault(dst, Node(id=dst))
            graph.edges.append(Edge(src=prev, dst=dst, artifacts=artifacts, guard=guard))
        prev = dst


def _leading_id(segment: str) -> Optional[str]:
    m = _LEADING_ID_RE.match(segment)
    return m.group(1) if m else None


def _trailing_id(segment: str) -> Optional[str]:
    m = _TRAILING_ID_RE.search(segment)
    return m.group(1) if m else None


def _derive_loops(graph: Graph) -> None:
    """Find each loop's stop-check and split its edges into continue/exit."""
    graph.loops = []
    for node in graph.nodes.values():
        if node.kind != "decision":
            continue
        outs = graph.out_edges(node.id)
        # A stop-check sits on a cycle: at least one outgoing edge re-enters it.
        continue_edges = [e for e in outs if _reaches(graph, e.dst, node.id)]
        exit_edges = [e for e in outs if e not in continue_edges]
        if not continue_edges:
            continue  # decision node that isn't a loop gate
        graph.loops.append(
            Loop(
                stop_check=node.id,
                cap=node.cap if node.cap is not None else 0,
                continue_edge=continue_edges[0],
                exit_edge=exit_edges[0] if exit_edges else None,
            )
        )


def _reaches(graph: Graph, start: str, target: str) -> bool:
    seen = set()
    stack = [start]
    while stack:
        cur = stack.pop()
        if cur == target:
            return True
        if cur in seen:
            continue
        seen.add(cur)
        stack.extend(e.dst for e in graph.out_edges(cur))
    return False
