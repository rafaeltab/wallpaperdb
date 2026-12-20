import { randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";

// Worktree stacks use 8000 + slot * 10, so slots below 1200 stay under this floor.
const lowestPort = 20000;

function ephemeralFloor() {
	try {
		const [low] = readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8")
			.trim()
			.split(/\s+/)
			.map(Number);
		if (Number.isInteger(low)) return low;
	} catch {}
	return 32768;
}

function isFree(port: number) {
	return new Promise<boolean>((resolve) => {
		const server = createServer();
		server.once("error", () => resolve(false));
		server.listen({ port, host: "0.0.0.0", exclusive: true }, () =>
			server.close(() => resolve(true)),
		);
	});
}

/**
 * Picks distinct free ports below the kernel's ephemeral range. A port from
 * `listen(0)` is released before the code under test binds it, and in that
 * gap Docker or any outbound socket on the host can take it.
 */
export async function freePorts(count: number) {
	const highest = Math.min(ephemeralFloor(), 65536);
	if (highest - lowestPort < count * 4)
		throw new Error(`No port range below the ephemeral floor ${highest}`);
	const ports = new Set<number>();
	for (let attempt = 0; ports.size < count; attempt++) {
		if (attempt > count * 100)
			throw new Error(`Found only ${ports.size} of ${count} free ports`);
		const port = randomInt(lowestPort, highest);
		if (!ports.has(port) && (await isFree(port))) ports.add(port);
	}
	return [...ports];
}
