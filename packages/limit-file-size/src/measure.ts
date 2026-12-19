import fs from "node:fs";
import { LimitFileSizeError } from "./error.ts";

export const metrics = ["characters", "lines"] as const;
export type Metric = (typeof metrics)[number];
export type Measurement = Record<Metric, number>;

const newline = 0x0a;
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
const buffer = Buffer.allocUnsafe(64 * 1024);

/**
 * Counts characters as bytes that are not UTF-8 continuation bytes, and lines
 * as newline bytes plus one for a non-empty file without a final newline.
 * Returns undefined when the path is missing or not a regular file, without
 * following symlinks.
 */
export function measure(filename: string): Measurement | undefined {
	const descriptor = open(filename);
	if (descriptor === undefined) return undefined;
	try {
		return fs.fstatSync(descriptor).isFile() ? count(descriptor) : undefined;
	} catch (error) {
		throw readFailure(filename, error);
	} finally {
		fs.closeSync(descriptor);
	}
}

function open(filename: string) {
	try {
		if (isSymlinkWithoutNoFollow(filename)) return undefined;
		// O_NONBLOCK keeps an untracked FIFO from blocking the open.
		return fs.openSync(
			filename,
			O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0),
		);
	} catch (error) {
		const code = errorCode(error);
		if (code === "ENOENT" || code === "ELOOP") return undefined;
		throw readFailure(filename, error);
	}
}

/** Windows has no O_NOFOLLOW, so it needs a separate symlink check. */
function isSymlinkWithoutNoFollow(filename: string) {
	return O_NOFOLLOW === undefined && fs.lstatSync(filename).isSymbolicLink();
}

function count(descriptor: number): Measurement {
	const counter = new Counter();
	for (
		let read = fs.readSync(descriptor, buffer);
		read > 0;
		read = fs.readSync(descriptor, buffer)
	) {
		counter.add(buffer, read);
	}
	return counter.measurement();
}

/** Measures content already in memory, such as a staged blob. */
export function measureBytes(bytes: Uint8Array): Measurement {
	const counter = new Counter();
	counter.add(bytes, bytes.length);
	return counter.measurement();
}

class Counter {
	#characters = 0;
	#lines = 0;
	#last = newline;

	add(bytes: Uint8Array, length: number) {
		if (length === 0) return;
		for (let index = 0; index < length; index++) {
			const byte = bytes[index];
			if ((byte & 0xc0) !== 0x80) this.#characters++;
			if (byte === newline) this.#lines++;
		}
		this.#last = bytes[length - 1];
	}

	measurement(): Measurement {
		const unterminated = this.#last === newline ? 0 : 1;
		return { characters: this.#characters, lines: this.#lines + unterminated };
	}
}

function readFailure(filename: string, error: unknown) {
	return new LimitFileSizeError(
		`Cannot read ${filename}: ${errorCode(error) ?? String(error)}`,
	);
}

function errorCode(error: unknown) {
	return error instanceof Error && "code" in error ? error.code : undefined;
}
