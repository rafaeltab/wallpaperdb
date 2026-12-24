import { randomInt } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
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
 * Holds the UDP port of the same number until this process exits, so no other
 * caller on this host gets the TCP port before the code under test binds it.
 */
function claim(port: number) {
	return new Promise<Socket | undefined>((resolve) => {
		const socket = createSocket("udp4");
		socket.once("error", () => {
			socket.close();
			resolve(undefined);
		});
		socket.bind({ port, address: "127.0.0.1", exclusive: true }, () => {
			socket.unref();
			resolve(socket);
		});
	});
}

/**
 * A port from `listen(0)` is released before the code under test binds it,
 * and in that gap Docker or any outbound socket on the host can take it.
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
		const claimed = await claim(port);
		if (!claimed) continue;
		if (await isFree(port)) ports.add(port);
		else claimed.close();
	}
	return [...ports];
}
