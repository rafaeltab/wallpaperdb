import { closeSync, openSync, writeSync } from "node:fs";
import { crc32, deflateRawSync } from "node:zlib";

// The capture contains a small, fixed set of files. Write one ZIP entry at a
// time using Node's built-in deflate and CRC, without needing pnpm install.
export function writeZip(
	path: string,
	entries: Iterable<readonly [string, Buffer]>,
) {
	const fd = openSync(path, "w");
	let offset = 0;
	const directory: Buffer[] = [];
	function write(data: Buffer) {
		let written = 0;
		while (written < data.length) {
			written += writeSync(fd, data, written, data.length - written);
		}
		offset += written;
	}
	try {
		for (const [name, data] of entries) {
			const filename = Buffer.from(name);
			const compressed = deflateRawSync(data, { level: 1 });
			const checksum = crc32(data);
			const local = Buffer.alloc(30);
			local.writeUInt32LE(0x04034b50, 0);
			local.writeUInt16LE(20, 4);
			local.writeUInt16LE(8, 8);
			local.writeUInt16LE(33, 12); // DOS date, 1980-01-01
			local.writeUInt32LE(checksum, 14);
			local.writeUInt32LE(compressed.length, 18);
			local.writeUInt32LE(data.length, 22);
			local.writeUInt16LE(filename.length, 26);

			const central = Buffer.alloc(46);
			central.writeUInt32LE(0x02014b50, 0);
			central.writeUInt16LE(20, 4);
			local.copy(central, 6, 4);
			central.writeUInt32LE(offset, 42);
			directory.push(Buffer.concat([central, filename]));
			write(local);
			write(filename);
			write(compressed);
		}
		const start = offset;
		for (const record of directory) write(record);
		const end = Buffer.alloc(22);
		end.writeUInt32LE(0x06054b50, 0);
		end.writeUInt16LE(directory.length, 8);
		end.writeUInt16LE(directory.length, 10);
		end.writeUInt32LE(offset - start, 12);
		end.writeUInt32LE(start, 16);
		write(end);
	} finally {
		closeSync(fd);
	}
}
