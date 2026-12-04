#!/usr/bin/env python3
"""Manage a job-local CI performance capture and package its sources."""

import argparse
from datetime import datetime, timezone
from http.client import HTTPException
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import urllib.request
import zipfile

import docker_builds
import docker_runtime
import runner
import turbo


BASE_SOURCES = ("runner-metadata.json", "runner-samples.jsonl", "github-job.json")
PROFILES = ("full", "cpu-memory")
SAMPLE_INTERVAL = 1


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


def start(profile, test_executions, capture_docker):
    began = time.monotonic()
    directory = new_directory()
    write_json(directory / ".start.json", {"clock": clock(), "profile": profile})
    append_command("GITHUB_ENV", "CI_PERFORMANCE_CAPTURE_DIR", directory)
    if test_executions:
        append_command("GITHUB_ENV", "CI_PERFORMANCE_TEST_CAPTURE_DIR", directory)
    with (directory / ".sampler.log").open("w") as log:
        subprocess.Popen(
            [sys.executable, "-B", __file__, "sample", str(directory), profile],
            stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True,
        )
    print(f"Started the CI runner sampler in {time.monotonic() - began:.3f}s")
    if capture_docker:
        start_docker(directory)


def start_docker(directory):
    seconds, nanos = divmod(time.time_ns(), 1_000_000_000)
    try:
        with (directory / ".docker-runtime.log").open("w") as log:
            subprocess.Popen(
                [sys.executable, "-B", __file__, "sample-docker", str(directory), f"{seconds}.{nanos:09d}"],
                stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True,
            )
    except OSError:
        warn("Could not start Docker runtime collection.")


def sample_runner(directory, profile):
    try:
        paths = runner.cgroups()
        write_json(directory / "runner-metadata.json", runner.metadata(paths, profile))
        next_tick = time.monotonic()
        with (directory / "runner-samples.jsonl").open("w", encoding="utf-8") as file:
            while directory.is_dir() and not (directory / ".stop").exists():
                sample = {"clock": clock(), **runner.sample(paths, profile)}
                file.write(json.dumps(sample, separators=(",", ":")) + "\n")
                file.flush()
                next_tick += SAMPLE_INTERVAL
                now = time.monotonic()
                # Skip missed intervals if a snapshot overruns.
                while next_tick < now:
                    next_tick += SAMPLE_INTERVAL
                time.sleep(next_tick - now)
        (directory / ".sampler-stopped").touch()
    except Exception:
        if directory.is_dir():
            (directory / ".sampler-failed").touch()
        raise


def start_state(directory):
    try:
        state = json.loads((directory / ".start.json").read_text(encoding="utf-8"))
        return state["clock"], state["profile"]
    except (OSError, KeyError, TypeError, ValueError):
        return None, None


def stop_runner(directory, started):
    (directory / ".stop").touch()
    if not started:
        return False
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline:
        if (directory / ".sampler-stopped").exists():
            return True
        if (directory / ".sampler-failed").exists():
            break
        time.sleep(0.05)
    warn("The runner sampler did not stop cleanly. Keeping available samples.")
    return False


def copy_samples(directory, archive):
    first = last = None
    count = 0
    with (directory / "runner-samples.jsonl").open("rb") as source:
        with archive.open("runner-samples.jsonl", "w", force_zip64=True) as destination:
            for line in source:
                # A killed or stalled sampler may leave a partially written final line.
                if not line.endswith(b"\n"):
                    break
                if first is None:
                    first = line
                last = line
                count += 1
                destination.write(line)
    return {
        "interval_ms": SAMPLE_INTERVAL * 1000,
        "count": count,
        "first_sample": json.loads(first)["clock"] if first else None,
        "last_sample": json.loads(last)["clock"] if last else None,
    }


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
    except (HTTPException, OSError, KeyError, TypeError, ValueError):
        warn("GitHub job and step timings are unavailable.")
        return None


def stop_docker(directory):
    if not (directory / ".docker-runtime.log").exists():
        return False
    deadline = time.monotonic() + 4
    while time.monotonic() < deadline:
        if (directory / ".docker-runtime-stopped").exists():
            return True
        if (directory / ".docker-runtime-failed").exists():
            break
        time.sleep(0.05)
    return False


def extra_sources():
    for name in os.environ.get("CAPTURE_SOURCE_FILES", "").split():
        if re.fullmatch(r"[a-z0-9][a-z0-9._-]*\.jsonl?", name) and name not in (
            *BASE_SOURCES, "manifest.json", turbo.RUNS_SOURCE, turbo.CACHE_SOURCE, docker_builds.SOURCE,
            *docker_runtime.SOURCES,
        ):
            yield name
        else:
            warn("Skipping an invalid extra source filename.")


def source_status(directory, name, status):
    path = directory / name
    if path.is_file() and not path.is_symlink() and path.stat().st_size:
        return status
    return "missing"


def copy_extra_jsonl(directory, archive, name, status):
    discarded = False
    with (directory / name).open("rb") as source, archive.open(name, "w", force_zip64=True) as destination:
        for line in source:
            if not line.strip():
                continue
            try:
                json.loads(line)
            except (ValueError, RecursionError):
                discarded = True
                continue
            destination.write(line)
    interrupted = next(directory.glob(f".{name}.*.running"), None) is not None
    if discarded or interrupted:
        warn(f"Keeping available records from incomplete source {name}.")
        return "partial"
    return status


def finish():
    began = time.monotonic()
    existing = os.environ.get("CI_PERFORMANCE_CAPTURE_DIR")
    directory = Path(existing) if existing and Path(existing).is_dir() else new_directory()
    start_clock, profile = start_state(directory)
    stopped = stop_runner(directory, start_clock is not None)
    job = capture_job(directory)
    if start_clock is None:
        warn("The runner sampler did not start.")
    extra = set(extra_sources())
    source_states = dict.fromkeys((*BASE_SOURCES, *sorted(extra)), "available")
    source_states["runner-samples.jsonl"] = "available" if stopped else "partial"
    source_states["github-job.json"] = "available" if job and job["completed_at"] else "partial"
    if os.environ.get("CAPTURE_TURBO_SUMMARIES") == "true":
        source_states[turbo.RUNS_SOURCE] = turbo.collect_summaries(
            os.environ.get("GITHUB_WORKSPACE", "."), directory / turbo.RUNS_SOURCE, warn
        )
        source_states[turbo.CACHE_SOURCE] = turbo.collect_cache_settings(
            directory, os.environ.get("CAPTURE_TURBO_CACHE_OVERRIDE_STEP"), warn
        )
    if os.environ.get("CAPTURE_DOCKER_BUILDS") == "true":
        source_states[docker_builds.SOURCE] = docker_builds.collect(directory / docker_builds.SOURCE, start_clock, warn)
    runtime_states = {}
    if os.environ.get("CAPTURE_DOCKER_RUNTIME") == "true":
        runtime_states = docker_runtime.source_states(directory, stop_docker(directory), warn)
    sources = {
        name: status if status == "missing" else source_status(directory, name, status)
        for name, status in source_states.items()
    }
    sources.update(runtime_states)
    if stopped and sources["runner-samples.jsonl"] == "missing":
        warn("The runner sampler did not record any samples.")
    manifest = {
        "schema_version": 1,
        "repository": os.environ.get("GITHUB_REPOSITORY"),
        "workflow": os.environ.get("GITHUB_WORKFLOW"),
        "workflow_ref": os.environ.get("GITHUB_WORKFLOW_REF"),
        "run_id": os.environ.get("GITHUB_RUN_ID"),
        "run_attempt": os.environ.get("GITHUB_RUN_ATTEMPT"),
        "job": os.environ.get("GITHUB_JOB"),
        "job_id": job.get("id") if job else None,
        "commit_sha": os.environ.get("CAPTURE_CHECKOUT_SHA") or os.environ.get("GITHUB_SHA"),
        "event": os.environ.get("GITHUB_EVENT_NAME"),
        "workload_status": os.environ.get("CAPTURE_WORKLOAD_STATUS"),
        "clock_reference": start_clock or clock(),
        "runner_profile": profile,
        "sources": sources,
    }
    eligibility = os.environ.get("CAPTURE_TURBO_CACHE_ELIGIBLE")
    if eligibility in ("true", "false"):
        manifest["turbo_remote_cache"] = {
            "eligible": eligibility == "true",
            "setup_outcome": os.environ.get("CAPTURE_TURBO_CACHE_SETUP_OUTCOME") or None,
        }
    archive_path = directory / "performance-capture.zip"
    with zipfile.ZipFile(archive_path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name, status in sources.items():
            if status == "missing":
                continue
            if name == "runner-samples.jsonl":
                manifest["sampling"] = copy_samples(directory, archive)
            elif name in runtime_states or (name in extra and name.endswith(".jsonl")):
                sources[name] = copy_extra_jsonl(directory, archive, name, status)
            else:
                archive.write(directory / name, name)
        archive.writestr("manifest.json", json.dumps(manifest, indent=2) + "\n")
    append_command("GITHUB_OUTPUT", "archive", archive_path)
    sampling = manifest.get("sampling")
    if sampling and sampling["count"]:
        elapsed_us = sampling["last_sample"]["monotonic_us"] - sampling["first_sample"]["monotonic_us"]
        print(f"Recorded {sampling['count']} runner samples over {elapsed_us / 1_000_000:.3f}s")
    print(f"Finalized CI performance capture in {time.monotonic() - began:.3f}s ({archive_path.stat().st_size} bytes)")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    start_parser = commands.add_parser("start")
    start_parser.add_argument("profile", choices=PROFILES)
    start_parser.add_argument("--test-executions", action="store_true")
    start_parser.add_argument("--docker-runtime", action="store_true")
    sample_parser = commands.add_parser("sample")
    sample_parser.add_argument("directory", type=Path)
    sample_parser.add_argument("profile", choices=PROFILES)
    commands.add_parser("start-docker")
    docker_parser = commands.add_parser("sample-docker")
    docker_parser.add_argument("directory", type=Path)
    docker_parser.add_argument("since")
    commands.add_parser("finish")
    cache_parser = commands.add_parser("turbo-cache")
    cache_parser.add_argument("step")
    args = parser.parse_args()
    if args.command == "start":
        start(args.profile, args.test_executions, args.docker_runtime)
    elif args.command == "sample":
        sample_runner(args.directory, args.profile)
    elif args.command == "start-docker":
        directory = os.environ.get("CI_PERFORMANCE_CAPTURE_DIR")
        if directory:
            start_docker(Path(directory))
    elif args.command == "sample-docker":
        try:
            docker_runtime.collect(args.directory, args.since, clock)
        except Exception:
            if args.directory.is_dir():
                (args.directory / ".docker-runtime-failed").touch()
            raise
    elif args.command == "turbo-cache":
        directory = os.environ.get("CI_PERFORMANCE_CAPTURE_DIR")
        if directory:
            try:
                turbo.record_cache_step(Path(directory), args.step, clock())
            except OSError:
                warn("Could not record Turbo cache settings for a workload step.")
    else:
        finish()
