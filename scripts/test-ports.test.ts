import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { freePorts } from "./test-ports.ts";
import { packageInterfaceTests } from "./test-tags.ts";

function ephemeralFloor() {
	try {
		return Number(
			readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8").split(
				/\s+/,
			)[0],
		);
	} catch {
		return 32768;
	}
}

test(
	"fixture ports are distinct and stay out of the worktree and ephemeral ranges",
	packageInterfaceTests,
	async () => {
		const ports = await freePorts(8);
		expect(new Set(ports).size).toBe(8);
		for (const port of ports) {
			expect(port).toBeGreaterThanOrEqual(20000);
			expect(port).toBeLessThan(ephemeralFloor());
		}
	},
);

test(
	"concurrent callers never share a fixture port",
	packageInterfaceTests,
	async () => {
		const calls = await Promise.all(
			Array.from({ length: 6 }, () => freePorts(100)),
		);
		expect(new Set(calls.flat()).size).toBe(600);
	},
);
