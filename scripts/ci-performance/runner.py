"""Read Linux runner counters. CPU and I/O counts are cumulative."""

import os
from pathlib import Path
import re


PROC = Path("/proc")
CGROUP = Path("/sys/fs/cgroup")
CPU_FIELDS = "user nice system idle iowait irq softirq steal guest guest_nice".split()
DISK_FIELDS = (
    "reads_completed reads_merged sectors_read read_ms "
    "writes_completed writes_merged sectors_written write_ms "
    "ios_in_progress io_ms weighted_io_ms "
    "discards_completed discards_merged sectors_discarded discard_ms "
    "flushes_completed flush_ms"
).split()


def read(path):
    try:
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None


def integer_fields(path):
    data = read(path)
    if data is None:
        return None
    fields = {}
    for line in data.splitlines():
        key, value, *_ = line.split()
        fields[key.rstrip(":")] = int(value)
    return fields


def cgroups():
    if not (CGROUP / "cgroup.controllers").is_file():
        return ()
    for line in (read(PROC / "self/cgroup") or "").splitlines():
        if line.startswith("0::/"):
            path = CGROUP / line.removeprefix("0::/")
            if ".." not in path.parts and path.is_dir():
                relative = path.relative_to(CGROUP)
                return (*reversed(relative.parents), relative)
    return ()


def cgroup_limits(paths, profile):
    filenames = (
        "cpu.max", "cpuset.cpus.effective", "memory.max", "memory.high",
        "memory.swap.max",
    )
    if profile == "full":
        filenames += ("io.max",)
    return {
        str(path): {
            filename: value.strip() if value is not None else None
            for filename in filenames
            for value in (read(CGROUP / path / filename),)
        }
        for path in paths
    }


def minimum_limit(values):
    return min((int(value) for value in values if value not in (None, "max")), default=None)


def metadata(paths, profile):
    cpuinfo = (read(PROC / "cpuinfo") or "").splitlines()
    model = next((line.partition(":")[2].strip() for line in cpuinfo if line.startswith("model name")), None)
    clocks = [float(line.partition(":")[2]) for line in cpuinfo if line.startswith("cpu MHz")]
    limits = cgroup_limits(paths, profile)
    affinity = sorted(os.sched_getaffinity(0))
    cpu_quotas = [
        int(quota) / int(period)
        for group in limits.values() if group["cpu.max"]
        for quota, period in (group["cpu.max"].split(),)
        if quota != "max"
    ]
    return {
        "profile": profile,
        "runner_image": {"os": os.environ.get("ImageOS"), "version": os.environ.get("ImageVersion")},
        "runner_arch": os.environ.get("RUNNER_ARCH"),
        "kernel_release": os.uname().release,
        "visible_vcpus": os.cpu_count(),
        "cpu_model": model,
        "cpu_affinity": affinity,
        "cpu_reported_mhz": clocks or None,
        "clock_ticks_per_second": os.sysconf("SC_CLK_TCK"),
        "total_memory_kib": (integer_fields(PROC / "meminfo") or {}).get("MemTotal"),
        "cgroup_v2_limits": limits or None,
        "effective_cpu_capacity_cores": min([len(affinity), *cpu_quotas]),
        "visible_memory_limit_bytes": minimum_limit(group["memory.max"] for group in limits.values()),
        "visible_swap_limit_bytes": minimum_limit(group["memory.swap.max"] for group in limits.values()),
        "sampler_pid": os.getpid(),
    }


def cpu_stats():
    cpus = {}
    runnable = blocked = None
    for line in (read(PROC / "stat") or "").splitlines():
        key, *values = line.split()
        if re.fullmatch(r"cpu\d*", key):
            cpus[key] = dict(zip(CPU_FIELDS, map(int, values)))
        elif key == "procs_running":
            runnable = int(values[0])
        elif key == "procs_blocked":
            blocked = int(values[0])
    return cpus or None, runnable, blocked


def processes():
    page_size = os.sysconf("SC_PAGE_SIZE")
    processes = []
    for path in PROC.iterdir():
        if not path.name.isdecimal():
            continue
        data = read(path / "stat")
        if data is None:
            continue
        # A comm can contain spaces, newlines and parentheses. The last ")" ends it.
        comm, end, fields = data.partition("(")[2].rpartition(")")
        values = fields.split()
        if not end or len(values) < 22:
            continue
        processes.append({
            "pid": int(path.name),
            "comm": comm,
            "parent_pid": int(values[1]),
            "state": values[0],
            "user_ticks": int(values[11]),
            "system_ticks": int(values[12]),
            "start_ticks": int(values[19]),
            "rss_bytes": int(values[21]) * page_size,
        })
    return processes


def pressure(resource):
    data = read(PROC / "pressure" / resource)
    if data is None:
        return None
    result = {}
    for line in data.splitlines():
        category, *pairs = line.split()
        values = dict(pair.split("=") for pair in pairs)
        result[category] = {
            key: int(value) if key == "total" else float(value) for key, value in values.items()
        }
    return result


def disk_stats():
    data = read(PROC / "diskstats")
    if data is None:
        return None
    devices = []
    for line in data.splitlines():
        major, minor, name, *values = line.split()
        devices.append({
            "major": int(major),
            "minor": int(minor),
            "device": name,
            **dict(zip(DISK_FIELDS, map(int, values))),
        })
    return devices


def sample(paths, profile):
    cpus, runnable, blocked = cpu_stats()
    memory = integer_fields(PROC / "meminfo")
    result = {
        "cpu_ticks": cpus,
        "runnable_processes": runnable,
        "memory_kib": {key: memory.get(key) for key in (
            "MemTotal", "MemAvailable", "MemFree", "Cached", "Dirty", "Writeback",
            "SwapTotal", "SwapFree",
        )} if memory is not None else None,
    }
    if profile == "full":
        vmstat = integer_fields(PROC / "vmstat") or {}
        result.update(
            blocked_processes=blocked,
            processes=processes(),
            pressure={resource: pressure(resource) for resource in ("cpu", "memory", "io")},
            disk=disk_stats(),
            swap_pages_in=vmstat.get("pswpin"),
            swap_pages_out=vmstat.get("pswpout"),
            cgroup_v2_cpu={
                str(path): integer_fields(CGROUP / path / "cpu.stat") for path in paths
            } or None,
        )
    return result
