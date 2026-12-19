import fs from "node:fs";
import { LimitFileSizeError } from "./error.ts";

const newline = 0x0a;

/**
 * Reads a file in fixed-size chunks, so content of any size is passed on
 * without holding more than one chunk in memory.
 */
export class ChunkReader {
	readonly #descriptor: number;
	readonly #buffer = Buffer.allocUnsafe(64 * 1024);
	#position = 0;
	#start = 0;
	#end = 0;

	constructor(descriptor: number) {
		this.#descriptor = descriptor;
	}

	/** The text up to the next newline, which is consumed. */
	line(): string {
		const parts: Buffer[] = [];
		while (this.#available()) {
			const found = this.#buffer.indexOf(newline, this.#start);
			const end = found === -1 || found >= this.#end ? this.#end : found;
			parts.push(Buffer.from(this.#buffer.subarray(this.#start, end)));
			this.#start = end;
			if (end !== this.#end) {
				this.#start++;
				break;
			}
		}
		return Buffer.concat(parts).toString("utf8");
	}

	/** Passes the next `length` bytes to `consume`, one chunk at a time. */
	read(length: number, consume: (chunk: Buffer) => void) {
		for (let remaining = length; remaining > 0; ) {
			if (!this.#available()) {
				throw new LimitFileSizeError("git cat-file output ended early");
			}
			const size = Math.min(remaining, this.#end - this.#start);
			consume(this.#buffer.subarray(this.#start, this.#start + size));
			this.#start += size;
			remaining -= size;
		}
	}

	/** Whether unread bytes are buffered, reading the next chunk if needed. */
	#available() {
		if (this.#start < this.#end) return true;
		const read = fs.readSync(
			this.#descriptor,
			this.#buffer,
			0,
			this.#buffer.length,
			this.#position,
		);
		this.#position += read;
		this.#start = 0;
		this.#end = read;
		return read > 0;
	}
}
