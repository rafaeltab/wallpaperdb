"""Record container events and resource counters from the job's Docker Engine."""

from http.client import HTTPConnection, HTTPException
import json
import os
import re
import socket
import subprocess
from threading import Event, Thread
import time
from urllib.parse import urlencode


EVENTS_SOURCE = "docker-events.jsonl"
SAMPLES_SOURCE = "docker-samples.jsonl"
SOURCES = (EVENTS_SOURCE, SAMPLES_SOURCE)
INTERVAL = 5
REQUEST_TIMEOUT = 2
API = "/v1.44"
READ_ERRORS = (HTTPException, OSError, TypeError, ValueError, KeyError, RecursionError)
LIFECYCLE_EVENTS = {"create", "start", "die", "stop", "restart", "destroy", "oom"}


class EngineConnection(HTTPConnection):
    def __init__(self, path):
        super().__init__("localhost", timeout=REQUEST_TIMEOUT)
        self.path = path

    def connect(self):
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(self.timeout)
            client.connect(self.path)
            self.sock = client.dup()


def socket_path():
    host = os.environ.get("DOCKER_HOST")
    if os.environ.get("DOCKER_CONTEXT") or not host:
        host = subprocess.check_output(
            ["docker", "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
            text=True, timeout=REQUEST_TIMEOUT,
        ).strip()
    if not host.startswith("unix:///"):
        raise ValueError("Docker runtime capture requires a local Unix socket")
    return host.removeprefix("unix://")


def mark(directory, name, state):
    (directory / f".{name}.{state}").touch()


def write_row(file, row):
    file.write(json.dumps(row, separators=(",", ":"), allow_nan=False) + "\n")
    file.flush()


def lifecycle_event(event):
    action = event["Action"]
    if event["Type"] != "container" or (
        action not in LIFECYCLE_EVENTS and not action.startswith("health_status: ")
    ):
        return None
    actor = event["Actor"]
    attributes = actor.get("Attributes", {})
    return {
        "timestamp_ms": event["timeNano"] // 1_000_000,
        "container_id": actor["ID"],
        "action": action,
        "name": attributes.get("name"),
        "image": attributes.get("image"),
        "compose_service": attributes.get("com.docker.compose.service"),
        "exit_code": attributes.get("exitCode"),
    }


def collect_events(directory, connection, since, stopping):
    try:
        # Keep a reference to the socket so the sampler can interrupt the streaming read.
        connection.connect()
        client = connection.sock
        query = urlencode({"since": since, "filters": json.dumps({"type": ["container"]})})
        connection.request("GET", f"{API}/events?{query}")
        with connection.getresponse() as response:
            if response.status != 200:
                raise OSError("Docker event stream is unavailable")
            client.settimeout(None)
            with (directory / EVENTS_SOURCE).open("w", encoding="utf-8") as file:
                mark(directory, EVENTS_SOURCE, "ready")
                for line in response:
                    try:
                        event = lifecycle_event(json.loads(line))
                        if event is not None:
                            write_row(file, event)
                    except (TypeError, ValueError, AttributeError, KeyError, RecursionError):
                        mark(directory, EVENTS_SOURCE, "partial")
        if not stopping.is_set():
            mark(directory, EVENTS_SOURCE, "partial")
    except READ_ERRORS:
        if not stopping.is_set():
            mark(directory, EVENTS_SOURCE, "partial")
    finally:
        connection.close()


def read_engine(path, endpoint):
    connection = EngineConnection(path)
    try:
        connection.request("GET", API + endpoint)
        with connection.getresponse() as response:
            if response.status in (404, 409) and endpoint.endswith("one-shot=true"):
                # The container can exit between listing and sampling.
                return None
            if response.status != 200:
                raise OSError("Docker resource counters are unavailable")
            return json.load(response)
    finally:
        connection.close()


def counter_total(entries, key):
    values = [entry[key] for entry in entries if key in entry]
    return sum(values) if values else None


def resource_sample(container_id, stats, clock):
    read = stats.get("read")
    if not read or read.startswith("0001-"):
        return None
    memory = stats.get("memory_stats", {})
    disk = stats.get("blkio_stats", {}).get("io_service_bytes_recursive") or []
    networks = list(stats.get("networks", {}).values())
    return {
        "clock": clock(),
        "engine_read_at": read,
        "container_id": container_id,
        "cpu_usage_ns": stats.get("cpu_stats", {}).get("cpu_usage", {}).get("total_usage"),
        "memory_usage_bytes": memory.get("usage"),
        "memory_limit_bytes": memory.get("limit"),
        "block_read_bytes": counter_total([entry for entry in disk if entry["op"].lower() == "read"], "value"),
        "block_write_bytes": counter_total([entry for entry in disk if entry["op"].lower() == "write"], "value"),
        "network_rx_bytes": counter_total(networks, "rx_bytes"),
        "network_tx_bytes": counter_total(networks, "tx_bytes"),
    }


def sample_running_containers(directory, path, file, clock, finished):
    try:
        containers = read_engine(path, "/containers/json")
        if not isinstance(containers, list):
            raise ValueError("Invalid Docker container list")
        mark(directory, SAMPLES_SOURCE, "ready")
    except READ_ERRORS:
        mark(directory, SAMPLES_SOURCE, "partial")
        return
    for container in containers:
        if finished():
            break
        try:
            container_id = container["Id"]
            if not re.fullmatch(r"[a-f0-9]{64}", container_id):
                raise ValueError("Invalid Docker container ID")
            stats = read_engine(path, f"/containers/{container_id}/stats?stream=false&one-shot=true")
            if stats is not None:
                sample = resource_sample(container_id, stats, clock)
                if sample is not None:
                    write_row(file, sample)
        except (*READ_ERRORS, AttributeError):
            mark(directory, SAMPLES_SOURCE, "partial")


def collect(directory, since, clock):
    path = socket_path()
    connection = EngineConnection(path)
    stopping = Event()
    events = Thread(
        target=collect_events, args=(directory, connection, since, stopping), daemon=True,
    )

    def finished():
        return not directory.is_dir() or (directory / ".stop").exists()

    events.start()
    try:
        next_tick = time.monotonic()
        with (directory / SAMPLES_SOURCE).open("w", encoding="utf-8") as file:
            while not finished():
                now = time.monotonic()
                if now >= next_tick:
                    sample_running_containers(directory, path, file, clock, finished)
                    next_tick = now + INTERVAL
                time.sleep(0.1)
    finally:
        # Let the event stream drain after the workload's last cleanup command.
        events.join(timeout=0.25)
        stopping.set()
        client = connection.sock
        if client:
            try:
                client.shutdown(socket.SHUT_RD)
            except OSError:
                pass
        events.join(timeout=REQUEST_TIMEOUT)
    if not events.is_alive():
        (directory / ".docker-runtime-stopped").touch()


def source_states(directory, stopped, warn):
    states = {}
    for name in SOURCES:
        state = "available"
        if not (directory / f".{name}.ready").exists() or not (directory / name).is_file():
            state = "missing"
        elif not stopped or (directory / f".{name}.partial").exists():
            state = "partial"
        if state != "available":
            warn(f"Docker runtime source {name} is {state}.")
        states[name] = state
    return states
