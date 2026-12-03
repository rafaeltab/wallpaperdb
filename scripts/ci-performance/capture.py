#!/usr/bin/env python3
"""Manage a job-local CI performance capture and package its sources."""

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import tempfile
import time
import urllib.request
import zipfile


BASE_SOURCES = ("runner-metadata.json", "runner-samples.jsonl", "github-job.json")


def clock():
    return {
        "timestamp": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "monotonic_us": time.monotonic_ns() // 1000,
    }


def write_json(path, data):
    with path.open("w", encoding="utf-8") as file:
        json.dump(data, file, indent=2)
        file.write("\n")


def append_command(variable, key, value):
    with open(os.environ[variable], "a", encoding="utf-8") as file:
        file.write(f"{key}={value}\n")


def warn(message):
    print(f"::warning title=CI performance capture::{message}", flush=True)


def new_directory():
    return Path(tempfile.mkdtemp(prefix="ci-performance-", dir=os.environ["RUNNER_TEMP"]))


def github_job():
    token = os.environ.get("CAPTURE_GITHUB_TOKEN")
    if not token:
        raise ValueError("GitHub Actions token unavailable")
    api = os.environ["GITHUB_API_URL"]
    repo = os.environ["GITHUB_REPOSITORY"]
    run = os.environ["GITHUB_RUN_ID"]
    attempt = os.environ["GITHUB_RUN_ATTEMPT"]
    name = os.environ["CAPTURE_JOB_NAME"]
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json"}
    matches = []
    for page in range(1, 11):
        url = f"{api}/repos/{repo}/actions/runs/{run}/attempts/{attempt}/jobs?per_page=100&page={page}"
        with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=5) as response:
            data = json.load(response)
        matches.extend(job for job in data["jobs"] if job["name"] == name)
        if page * 100 >= data["total_count"]:
            break
    if len(matches) > 1:
        matches = [job for job in matches if job.get("runner_name") == os.environ.get("RUNNER_NAME")]
    if len(matches) != 1:
        raise ValueError("The current job could not be identified")
    job = matches[0]
    return {
        "observed_at": clock(),
        **{key: job.get(key) for key in ("id", "name", "status", "conclusion", "started_at", "completed_at", "steps")},
    }


def capture_job(directory):
    try:
        job = github_job()
        write_json(directory / "github-job.json", job)
        return job
    except (OSError, KeyError, TypeError, ValueError):
        warn("GitHub job and step timings are unavailable.")
        return None


def extra_sources():
    for name in os.environ.get("CAPTURE_SOURCE_FILES", "").split():
        if re.fullmatch(r"[a-z0-9][a-z0-9._-]*\.jsonl?", name) and name != "manifest.json":
            yield name
        else:
            warn("Skipping an invalid extra source filename.")


def source_status(directory, name, status):
    path = directory / name
    if path.is_file() and not path.is_symlink() and path.stat().st_size:
        return status
    return "missing"


def finish():
    began = time.monotonic()
    existing = os.environ.get("CAPTURE_DIR")
    directory = Path(existing) if existing else new_directory()
    job = capture_job(directory)
    if not existing:
        warn("The runner sampler did not start.")
    source_states = dict.fromkeys((*BASE_SOURCES, *extra_sources()), "available")
    source_states["github-job.json"] = "available" if job and job["completed_at"] else "partial"
    sources = {
        name: source_status(directory, name, status) for name, status in source_states.items()
    }
    manifest = {
        "schema_version": 1,
        "repository": os.environ.get("GITHUB_REPOSITORY"),
        "workflow": os.environ.get("GITHUB_WORKFLOW"),
        "workflow_ref": os.environ.get("GITHUB_WORKFLOW_REF"),
        "run_id": os.environ.get("GITHUB_RUN_ID"),
        "run_attempt": os.environ.get("GITHUB_RUN_ATTEMPT"),
        "job": os.environ.get("GITHUB_JOB"),
        "job_id": job.get("id") if job else None,
        "commit_sha": os.environ.get("GITHUB_SHA"),
        "event": os.environ.get("GITHUB_EVENT_NAME"),
        "workload_status": os.environ.get("CAPTURE_WORKLOAD_STATUS"),
        "clock_reference": clock(),
        "sources": sources,
    }
    write_json(directory / "manifest.json", manifest)
    archive_path = directory / "performance-capture.zip"
    with zipfile.ZipFile(archive_path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.write(directory / "manifest.json", "manifest.json")
        for name, status in sources.items():
            if status != "missing":
                archive.write(directory / name, name)
    append_command("GITHUB_OUTPUT", "archive", archive_path)
    print(f"Packaged CI performance capture in {time.monotonic() - began:.3f}s ({archive_path.stat().st_size} bytes)")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["finish"])
    parser.parse_args()
    finish()
