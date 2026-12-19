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
	let characters = 0;
	let lines = 0;
	let last = newline;
	for (
		let read = fs.readSync(descriptor, buffer);
		read > 0;
		read = fs.readSync(descriptor, buffer)
	) {
		for (let index = 0; index < read; index++) {
			const byte = buffer[index];
			if ((byte & 0xc0) !== 0x80) characters++;
			if (byte === newline) lines++;
		}
		last = buffer[read - 1];
	}
	return { characters, lines: last === newline ? lines : lines + 1 };
}

function readFailure(filename: string, error: unknown) {
	return new LimitFileSizeError(
		`Cannot read ${filename}: ${errorCode(error) ?? String(error)}`,
	);
}

function errorCode(error: unknown) {
	return error instanceof Error && "code" in error ? error.code : undefined;
}
