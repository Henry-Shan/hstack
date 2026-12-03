#!/usr/bin/env python3
"""Build a code knowledge graph of the current project into graphify-out/.

Run by `hstack map build`, with graphify's own interpreter.

What counts as "this project's code" is derived, not configured: the files git
tracks, plus new ones it has not been told to ignore. That is the one list
every repository already maintains and keeps honest — it leaves out
node_modules, build output and everything else in .gitignore without this
script knowing any of their names. Outside a repository it falls back to
graphify's own walk, which skips the usual noise directories.

Extraction is tree-sitter over the source: deterministic, offline, no API key
and no tokens. graphify's optional community-labelling pass, which does use a
model, is not run, so communities are numbered rather than named.

This is a real file with a __main__ guard, and both halves are load-bearing.
graphify extracts in a multiprocessing pool, and macOS starts workers with
spawn, which re-imports __main__ from its path. A script piped in on stdin has
no path: every worker dies, the pool breaks, and extraction silently falls back
to one file at a time.
"""

import json
import subprocess
import sys
import time
from pathlib import Path

try:
    from graphify.analyze import god_nodes, suggest_questions, surprising_connections
    from graphify.build import build_from_json
    from graphify.cluster import cluster, score_all
    from graphify.export import to_json
    from graphify.extract import collect_files, extract
    from graphify.report import generate
except ImportError as err:  # pragma: no cover - reported by the caller
    sys.exit(f"graphify is not importable from this interpreter: {err}")

OUT = Path("graphify-out")


def project_files() -> list[Path]:
    """Source files graphify can read, limited to what belongs to the project."""
    found = collect_files(Path("."), root=Path("."))
    listed = subprocess.run(
        ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        capture_output=True, text=True, check=False,
    )
    if listed.returncode != 0:
        return found
    tracked = {p for p in listed.stdout.split("\0") if p}
    return [f for f in found if f.as_posix().removeprefix("./") in tracked]


def main() -> None:
    files = project_files()
    if not files:
        sys.exit("no source files graphify can read were found here")
    words = sum(max(1, f.stat().st_size // 6) for f in files if f.exists())
    print(f"{len(files)} source files")

    started = time.time()
    ast = extract(files, cache_root=Path("."))
    print(f"extracted {len(ast['nodes'])} nodes, {len(ast['edges'])} edges in {time.time() - started:.0f}s")

    extraction = {"nodes": ast["nodes"], "edges": ast["edges"], "hyperedges": [], "input_tokens": 0, "output_tokens": 0}
    detection = {
        "total_files": len(files),
        "total_words": words,
        "files": {"code": [str(f) for f in files], "docs": [], "images": [], "video": [], "audio": []},
    }
    OUT.mkdir(exist_ok=True)
    (OUT / ".graphify_python").write_text(sys.executable, encoding="utf-8")
    (OUT / ".graphify_root").write_text(str(Path.cwd()), encoding="utf-8")
    (OUT / ".graphify_extract.json").write_text(json.dumps(extraction, ensure_ascii=False), encoding="utf-8")
    (OUT / ".graphify_detect.json").write_text(json.dumps(detection, ensure_ascii=False), encoding="utf-8")

    graph = build_from_json(extraction, root=".", directed=False)
    if graph.number_of_nodes() == 0:
        sys.exit("extraction produced no nodes — refusing to write an empty graph")

    communities = cluster(graph)
    cohesion = score_all(graph, communities)
    gods = god_nodes(graph)
    surprises = surprising_connections(graph, communities)
    labels = {cid: f"Community {cid}" for cid in communities}
    questions = suggest_questions(graph, communities, labels)

    # to_json refuses to shrink an existing graph, so a broken run cannot
    # clobber a good one.
    if not to_json(graph, communities, str(OUT / "graph.json")):
        sys.exit("refused to shrink graphify-out/graph.json; delete it to force a smaller rebuild")

    (OUT / "GRAPH_REPORT.md").write_text(
        generate(graph, communities, cohesion, labels, gods, surprises, detection,
                 {"input": 0, "output": 0}, ".", suggested_questions=questions),
        encoding="utf-8",
    )
    (OUT / ".graphify_analysis.json").write_text(
        json.dumps({
            "communities": {str(k): v for k, v in communities.items()},
            "cohesion": {str(k): v for k, v in cohesion.items()},
            "gods": gods, "surprises": surprises, "questions": questions,
        }, ensure_ascii=False),
        encoding="utf-8",
    )
    print(f"graph: {graph.number_of_nodes()} nodes, {graph.number_of_edges()} edges, {len(communities)} communities")
    print("report: graphify-out/GRAPH_REPORT.md")


if __name__ == "__main__":
    main()
