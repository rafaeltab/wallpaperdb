import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { availableParallelism, cpus, release } from "node:os";
import { join } from "node:path";
import { readText, type RunnerProfile, stat } from "./files.ts";

const proc = "/proc";
const cgroup = "/sys/fs/cgroup";
const cpuFields =
	"user nice system idle iowait irq softirq steal guest guest_nice".split(" ");
const diskFields = (
	"reads_completed reads_merged sectors_read read_ms " +
	"writes_completed writes_merged sectors_written write_ms " +
	"ios_in_progress io_ms weighted_io_ms " +
	"discards_completed discards_merged sectors_discarded discard_ms " +
	"flushes_completed flush_ms"
).split(" ");

function lines(path: string) {
	return (readText(path)?.trim() ?? "").split("\n").filter(Boolean);
}

function fields(path: string) {
	const text = readText(path);
	if (text === null) return null;
	return Object.fromEntries(
		text
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => {
				const [key, value] = line.trim().split(/\s+/);
				return [key.replace(/:$/, ""), Number(value)];
			}),
	);
}

function namedCounters(names: string[], values: string[]) {
	return Object.fromEntries(
		names
			.slice(0, values.length)
			.map((name, index) => [name, Number(values[index])]),
	);
}

export function cgroups() {
	if (!stat(join(cgroup, "cgroup.controllers"))?.isFile()) return [];
	const location = lines(join(proc, "self/cgroup")).find((line) =>
		line.startsWith("0::/"),
	);
	if (!location) return [];
	const segments = location.slice(4).split("/").filter(Boolean);
	if (
		segments.includes("..") ||
		!stat(join(cgroup, ...segments))?.isDirectory()
	)
		return [];
	return [
		".",
		...segments.map((_, index) => segments.slice(0, index + 1).join("/")),
	];
}

function systemValue(name: string) {
	try {
		const value = Number(
			execFileSync("getconf", [name], {
				encoding: "utf8",
				timeout: 1000,
			}).trim(),
		);
		return Number.isFinite(value) && value > 0 ? value : null;
	} catch {
		return null;
	}
}

function affinity() {
	const allowed = lines(join(proc, "self/status")).find((line) =>
		line.startsWith("Cpus_allowed_list:"),
	);
	if (!allowed) return null;
	return allowed
		.split(":")[1]
		.trim()
		.split(",")
		.flatMap((range) => {
			const [first, last = first] = range.split("-").map(Number);
			return Array.from(
				{ length: last - first + 1 },
				(_, index) => first + index,
			);
		});
}

function minimumLimit(values: (string | null)[]) {
	const limits = values
		.filter((value) => value !== null && value !== "max")
		.map(Number);
	return limits.length ? Math.min(...limits) : null;
}

export function metadata(paths: string[], profile: RunnerProfile) {
	const cpuInfo = lines(join(proc, "cpuinfo"));
	const model = cpuInfo
		.find((line) => line.startsWith("model name"))
		?.split(":")[1]
		.trim();
	const clocks = cpuInfo
		.filter((line) => line.startsWith("cpu MHz"))
		.map((line) => Number(line.split(":")[1]));
	const names = [
		"cpu.max",
		"cpuset.cpus.effective",
		"memory.max",
		"memory.high",
		"memory.swap.max",
	];
	if (profile === "full") names.push("io.max");
	const limits = Object.fromEntries(
		paths.map((path) => [
			path,
			Object.fromEntries(
				names.map((name) => [
					name,
					readText(join(cgroup, path, name))?.trim() ?? null,
				]),
			),
		]),
	);
	const groups = Object.values(limits);
	const cpuAffinity = affinity();
	const quotas = groups.flatMap((group) => {
		const [quota, period] = group["cpu.max"]?.split(/\s+/) ?? [];
		return quota && quota !== "max" ? [Number(quota) / Number(period)] : [];
	});
	return {
		profile,
		runner_image: {
			os: process.env.ImageOS ?? null,
			version: process.env.ImageVersion ?? null,
		},
		runner_arch: process.env.RUNNER_ARCH ?? null,
		kernel_release: release(),
		visible_vcpus: cpus().length || null,
		cpu_model: model ?? null,
		cpu_affinity: cpuAffinity,
		cpu_reported_mhz: clocks.length ? clocks : null,
		clock_ticks_per_second: systemValue("CLK_TCK"),
		total_memory_kib: fields(join(proc, "meminfo"))?.MemTotal ?? null,
		cgroup_v2_limits: paths.length ? limits : null,
		effective_cpu_capacity_cores: Math.min(
			cpuAffinity?.length ?? availableParallelism(),
			...quotas,
		),
		visible_memory_limit_bytes: minimumLimit(
			groups.map((group) => group["memory.max"]),
		),
		visible_swap_limit_bytes: minimumLimit(
			groups.map((group) => group["memory.swap.max"]),
		),
		sampler_pid: process.pid,
	};
}

function processes(pageSize: number | null) {
	return readdirSync(proc).flatMap((name) => {
		if (!/^\d+$/.test(name)) return [];
		const data = readText(join(proc, name, "stat"));
		if (!data) return [];
		// The command name may contain spaces, newlines and parentheses.
		const start = data.indexOf("(");
		const end = data.lastIndexOf(")");
		const values = data
			.slice(end + 1)
			.trim()
			.split(/\s+/);
		if (start < 0 || end <= start || values.length < 22) return [];
		return [
			{
				pid: Number(name),
				comm: data.slice(start + 1, end),
				parent_pid: Number(values[1]),
				state: values[0],
				user_ticks: Number(values[11]),
				system_ticks: Number(values[12]),
				start_ticks: Number(values[19]),
				rss_bytes: pageSize === null ? null : Number(values[21]) * pageSize,
			},
		];
	});
}

function pressure(resource: string) {
	const data = readText(join(proc, "pressure", resource));
	if (data === null) return null;
	return Object.fromEntries(
		data
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => {
				const [category, ...pairs] = line.split(/\s+/);
				return [
					category,
					Object.fromEntries(
						pairs.map((pair) => {
							const [key, value] = pair.split("=");
							return [key, Number(value)];
						}),
					),
				];
			}),
	);
}

function diskStats() {
	const data = readText(join(proc, "diskstats"));
	if (data === null) return null;
	return data
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const [major, minor, device, ...values] = line.trim().split(/\s+/);
			return {
				major: Number(major),
				minor: Number(minor),
				device,
				...namedCounters(diskFields, values),
			};
		});
}

export function runnerSampler(paths: string[], profile: RunnerProfile) {
	const pageSize = profile === "full" ? systemValue("PAGESIZE") : null;
	return () => {
		const cpuTicks: Record<string, Record<string, number>> = {};
		let runnable: number | null = null;
		let blocked: number | null = null;
		for (const line of lines(join(proc, "stat"))) {
			const [key, ...values] = line.trim().split(/\s+/);
			if (/^cpu\d*$/.test(key))
				cpuTicks[key] = namedCounters(cpuFields, values);
			if (key === "procs_running") runnable = Number(values[0]);
			if (key === "procs_blocked") blocked = Number(values[0]);
		}
		const memory = fields(join(proc, "meminfo"));
		const keys = [
			"MemTotal",
			"MemAvailable",
			"MemFree",
			"Cached",
			"Dirty",
			"Writeback",
			"SwapTotal",
			"SwapFree",
		];
		const sample = {
			cpu_ticks: Object.keys(cpuTicks).length ? cpuTicks : null,
			runnable_processes: runnable,
			memory_kib:
				memory &&
				Object.fromEntries(keys.map((key) => [key, memory[key] ?? null])),
		};
		if (profile === "cpu-memory") return sample;
		const vmstat = fields(join(proc, "vmstat"));
		return {
			...sample,
			blocked_processes: blocked,
			processes: processes(pageSize),
			pressure: {
				cpu: pressure("cpu"),
				memory: pressure("memory"),
				io: pressure("io"),
			},
			disk: diskStats(),
			swap_pages_in: vmstat?.pswpin ?? null,
			swap_pages_out: vmstat?.pswpout ?? null,
			cgroup_v2_cpu: paths.length
				? Object.fromEntries(
						paths.map((path) => [path, fields(join(cgroup, path, "cpu.stat"))]),
					)
				: null,
		};
	};
}
