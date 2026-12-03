"""Collect Turbo's native run summaries without changing the task graph."""

import json
from pathlib import Path


RUNS_SOURCE = "turbo-runs.json"


def collect_summaries(workspace, destination, warn):
    runs = []
    partial = False
    for path in sorted((Path(workspace) / ".turbo" / "runs").glob("*.json")):
        try:
            if path.is_symlink() or not path.is_file():
                raise ValueError("Expected a regular file")
            run = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(run, dict) or not isinstance(run.get("tasks"), list):
                raise ValueError("Expected a Turbo run summary")
            runs.append(run)
        except (OSError, ValueError):
            warn("Could not read a Turbo run summary. Keeping the available summaries.")
            partial = True
    if not runs:
        return "missing"
    temporary = destination.with_suffix(".tmp")
    try:
        with temporary.open("w", encoding="utf-8") as file:
            json.dump({"runs": runs}, file, separators=(",", ":"), allow_nan=False)
            file.write("\n")
        temporary.replace(destination)
    except (OSError, ValueError):
        warn("Could not write Turbo run summaries.")
        return "missing"
    return "partial" if partial else "available"
