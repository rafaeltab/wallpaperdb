import crypto from "node:crypto";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { expect, test, vi } from "vitest";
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

async function isUnclaimed(port: number) {
	const socket = createSocket("udp4");
	const unclaimed = await new Promise<boolean>((resolve) => {
		socket.once("error", () => resolve(false));
		socket.bind(port, "127.0.0.1", () => resolve(true));
	});
	await new Promise<void>((resolve) => socket.close(() => resolve()));
	return unclaimed;
}

async function listen(port: number) {
	const server = createServer();
	server.listen(port, "0.0.0.0");
	try {
		await once(server, "listening");
		return server;
	} catch {
		return undefined;
	}
}

async function occupyPort() {
	for (let port = 20000; port < ephemeralFloor(); port++) {
		const server = (await isUnclaimed(port)) && (await listen(port));
		if (server) return { port, server };
	}
	throw new Error("No port left to occupy");
}

test(
	"a fixture port stays claimed, and a candidate already in use does not",
	packageInterfaceTests,
	async () => {
		const occupied = await occupyPort();
		const pick = vi
			.spyOn(crypto, "randomInt")
			.mockImplementationOnce(() => occupied.port);
		syncBuiltinESMExports();
		try {
			const [port] = await freePorts(1);
			expect(pick.mock.calls.length).toBeGreaterThan(1);
			expect(port).not.toBe(occupied.port);
			expect(await isUnclaimed(port)).toBe(false);
			// Another process may briefly claim the port while it checks it.
			await expect
				.poll(() => isUnclaimed(occupied.port), { timeout: 10_000 })
				.toBe(true);
		} finally {
			pick.mockRestore();
			syncBuiltinESMExports();
			occupied.server.close();
		}
	},
);
