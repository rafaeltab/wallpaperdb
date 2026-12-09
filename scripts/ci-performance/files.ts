import {
	appendFileSync,
	lstatSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { hrtime } from "node:process";

export type SourceStatus = "available" | "partial" | "missing";
export type RunnerProfile = "full" | "cpu-memory";

export function clock() {
	return {
		timestamp: new Date().toISOString(),
		monotonic_us: Number(hrtime.bigint() / 1000n),
	};
}
export type Clock = ReturnType<typeof clock>;

export function warn(message: string) {
	console.log(`::warning title=CI performance capture::${message}`);
}

export function readText(path: string) {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return null;
	}
}

export function writeJson(path: string, value: unknown) {
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function appendRow(path: string, value: unknown) {
	appendFileSync(path, `${JSON.stringify(value)}\n`);
}

export function stat(path: string) {
	return lstatSync(path, { throwIfNoEntry: false });
}

export function parseJson(text: string): unknown {
	return JSON.parse(text, (_key, value: unknown) => {
		if (typeof value === "number" && !Number.isFinite(value)) {
			throw new Error("Non-finite JSON number");
		}
		return value;
	});
}

export function object(value: unknown): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("Expected a JSON object");
	}
	const record: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(value)) {
		record[key] = entry;
	}
	return record;
}
