"""Read BuildKit build records from the job's Docker Buildx builder."""

from datetime import datetime
import json
import re
import subprocess


SOURCE = "docker-builds.json"
BUILD_FIELDS = ("name", "completed_at", "status", "total_steps", "completed_steps", "cached_steps")


def history(*args):
    try:
        result = subprocess.run(
            ["docker", "buildx", "history", *args],
            capture_output=True, timeout=5, check=False,
        )
        return result.stdout, result.stderr, result.returncode == 0
    except subprocess.TimeoutExpired as error:
        return error.stdout or b"", error.stderr or b"", False
    except OSError:
        return b"", b"", False


def json_records(data):
    for line in data.splitlines():
        try:
            record = json.loads(line)
            yield record if isinstance(record, dict) else None
        except (ValueError, RecursionError):
            yield None


def vertex_timings(builder, ref):
    # Buildx writes rawjson solve updates to stderr, alongside CLI diagnostics.
    _, stderr, complete = history("logs", "--builder", builder, "--progress", "rawjson", ref)
    lines = b"\n".join(line for line in stderr.splitlines() if line.lstrip().startswith(b"{"))
    vertices = {}
    for update in json_records(lines):
        if update is None or not isinstance(update.get("vertexes", []), list):
            complete = False
            continue
        for vertex in update.get("vertexes", []):
            if not isinstance(vertex, dict) or not isinstance(vertex.get("digest"), str):
                complete = False
                continue
            digest = vertex["digest"]
            timings = vertices.setdefault(digest, {
                "digest": digest, "name": None, "started_at": None, "completed_at": None,
                "cached": None, "failed": False,
            })
            for source, field in (("name", "name"), ("started", "started_at"), ("completed", "completed_at")):
                if isinstance(vertex.get(source), str):
                    timings[field] = vertex[source]
            timings["failed"] |= bool(vertex.get("error"))
            if timings["failed"]:
                timings["cached"] = None
            elif vertex.get("cached") is True:
                timings["cached"] = True
            elif timings["completed_at"] and timings["cached"] is None:
                # BuildKit's rawjson omits false fields.
                timings["cached"] = False
    status = ("available" if complete else "partial") if vertices else "missing"
    return list(vertices.values()), status


def build_records(stdout, since):
    for record in json_records(stdout):
        if record is None:
            yield None
            continue
        ref = record.get("ref")
        created_at = record.get("created_at")
        if not isinstance(ref, str) or not re.fullmatch(r"[\w.-]+/[\w.-]+/[\w.-]+", ref):
            yield None
        elif not isinstance(created_at, str):
            yield None
        else:
            try:
                if datetime.fromisoformat(created_at) >= since:
                    yield {
                        "ref": ref, "created_at": created_at,
                        **{key: record[key] for key in BUILD_FIELDS if type(record.get(key)) in (str, int)},
                    }
            except (TypeError, ValueError):
                yield None


def collect(destination, start_clock, warn):
    if start_clock is None:
        warn("Docker build history is unavailable without a capture start time.")
        return "missing"
    since = datetime.fromisoformat(start_clock["timestamp"])
    stdout, _, complete = history("ls", "--format", "json", "--no-trunc")
    builds = []
    for build in build_records(stdout, since):
        if build is None:
            complete = False
            continue
        builder, _, ref = build["ref"].split("/")
        build["vertices"], build["vertices_status"] = vertex_timings(builder, ref)
        complete &= build["vertices_status"] == "available" and "completed_at" in build
        builds.append(build)
    if not builds:
        warn("No Docker build history was available for this capture.")
        return "missing"
    try:
        with destination.open("w", encoding="utf-8") as file:
            json.dump({"builds": builds}, file, indent=2)
            file.write("\n")
    except OSError:
        warn("Could not write Docker build timings.")
        return "missing"
    if not complete:
        warn("Some Docker build history or layer timings were unavailable.")
    return "available" if complete else "partial"
