"""Collect Turbo's native run summaries without changing the task graph."""

import json
import os
import re
from pathlib import Path


RUNS_SOURCE = "turbo-runs.json"
CACHE_SOURCE = "turbo-cache.json"
STEP_CACHE_FILE = ".turbo-cache-steps.jsonl"


def cache_settings():
    credentials = bool(
        os.environ.get("TURBO_TOKEN") and (os.environ.get("TURBO_TEAM") or os.environ.get("TURBO_TEAMID"))
    )
    requested = os.environ.get("TURBO_CACHE")
    cache = {"local": "rw", "remote": "rw"}
    if requested is not None:
        cache = {"local": "", "remote": ""}
        seen = set()
        for pair in requested.split(",") if requested else ():
            match = re.fullmatch(r"(local|remote):(rw|wr|r|w)?", pair)
            if not match or match[1] in seen:
                return {"local": None, "remote": None, "credentials_configured": credentials}
            location, mode = match.groups()
            seen.add(location)
            cache[location] = "rw" if mode == "wr" else mode or ""
    force = os.environ.get("TURBO_FORCE") in ("true", "1")
    remote_only = os.environ.get("TURBO_REMOTE_ONLY") in ("true", "1")
    remote_read_only = os.environ.get("TURBO_REMOTE_CACHE_READ_ONLY") in ("true", "1")
    configured = cache.copy()
    if force:
        cache = {location: mode.replace("r", "") for location, mode in cache.items()}
    if remote_only:
        cache["local"] = ""
    if not credentials:
        cache["remote"] = ""
    if remote_read_only:
        cache["remote"] = cache["remote"].replace("w", "")
    return {
        **cache,
        "credentials_configured": credentials,
        "overrides": {
            "cache": configured if requested is not None else None,
            "force": force,
            "remote_only": remote_only,
            "remote_read_only": remote_read_only,
        },
    }


def record_cache_step(directory, step, clock):
    with (directory / STEP_CACHE_FILE).open("a", encoding="utf-8") as file:
        file.write(json.dumps({"step": step, "clock": clock, **cache_settings()}) + "\n")


def collect_cache_settings(directory, warn):
    steps = []
    status = "available"
    try:
        with (directory / STEP_CACHE_FILE).open(encoding="utf-8") as file:
            for line in file:
                steps.append(json.loads(line))
    except FileNotFoundError:
        pass
    except (OSError, ValueError):
        warn("Could not read all Turbo cache step settings.")
        status = "partial"
    try:
        with (directory / CACHE_SOURCE).open("w", encoding="utf-8") as file:
            json.dump({"job": cache_settings(), "step_overrides": steps}, file, indent=2)
            file.write("\n")
    except OSError:
        warn("Could not write Turbo cache settings.")
        return "missing"
    return status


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
