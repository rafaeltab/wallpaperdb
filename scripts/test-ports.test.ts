import { createSocket } from "node:dgram";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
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

test(
	"a fixture port stays claimed, and a candidate already in use does not",
	packageInterfaceTests,
	async () => {
		const inUse = new Map<number, Server>();
		try {
			// Enough occupied ports that 500 random picks are certain to hit some.
			for (let port = 20000; inUse.size < 500; port++) {
				const server = (await isUnclaimed(port)) && (await listen(port));
				if (server) inUse.set(port, server);
			}
			const claimed = async (ports: Iterable<number>) => {
				const result: number[] = [];
				for (const port of ports)
					if (!(await isUnclaimed(port))) result.push(port);
				return result;
			};
			const ports = await freePorts(500);
			expect(await claimed(ports)).toEqual(ports);
			// Another process may briefly claim one while it checks it.
			await expect.poll(() => claimed(inUse.keys())).toEqual([]);
		} finally {
			for (const server of inUse.values()) server.close();
		}
	},
);
