import { describe, expect, test } from "vitest";
import { check } from "../src/index.ts";
import { temporaryRepository } from "./helpers/repository.ts";
import { packageInterfaceTests } from "./helpers/tags.ts";

const bytes = (...values: number[]) => Uint8Array.from(values);

// Characters and lines are counted by hand from each file's bytes.
const cases: [string, Uint8Array | string, number, number][] = [
	["an empty file", "", 0, 0],
	["a lone newline", "\n", 1, 1],
	["a missing final newline", "a\nb", 3, 2],
	["CRLF line endings", "a\r\nb\r\n", 6, 2],
	["a byte order mark", bytes(0xef, 0xbb, 0xbf, 0x61, 0x62, 0x0a), 4, 1],
	["multibyte code points", "é😀\n", 3, 1],
	[
		"invalid UTF-8 bytes",
		bytes(0x61, 0xff, 0x80, 0x80, 0xc3, 0x0a, 0x62),
		5,
		2,
	],
];

describe("measurement", packageInterfaceTests, () => {
	test.for(cases)(
		"a file with %s passes at exactly its size",
		([, content, characters, lines], t) => {
			const repository = temporaryRepository(t);
			repository.write("file.txt", content);

			const result = check({
				root: repository.root,
				maxCharacters: characters,
				maxLines: lines,
			});

			expect(result).toEqual({
				ok: true,
				checked: 1,
				violations: [],
				tightenable: [],
				written: false,
				warnings: [],
			});
		},
	);

	test.for(cases.filter(([, , characters]) => characters > 0))(
		"a file with %s fails one character and one line over the limits",
		([, content, characters, lines], t) => {
			const repository = temporaryRepository(t);
			repository.write("file.txt", content);

			const result = check({
				root: repository.root,
				maxCharacters: characters - 1,
				maxLines: lines - 1,
			});

			expect(result.ok).toBe(false);
			expect(result.violations).toEqual([
				{
					path: "file.txt",
					metric: "characters",
					size: characters,
					limit: characters - 1,
					reason: "limit",
				},
				{
					path: "file.txt",
					metric: "lines",
					size: lines,
					limit: lines - 1,
					reason: "limit",
				},
			]);
		},
	);

	test("a file larger than one read is measured in full", (t) => {
		const repository = temporaryRepository(t);
		repository.write("large.md", "é\n".repeat(150_000));

		const result = check({
			root: repository.root,
			maxCharacters: 299_999,
			maxLines: 150_000,
		});

		expect(result.violations).toEqual([
			{
				path: "large.md",
				metric: "characters",
				size: 300_000,
				limit: 299_999,
				reason: "limit",
			},
		]);
	});

	test("a file fails when it exceeds either limit", (t) => {
		const repository = temporaryRepository(t);
		repository.write("wide.ts", `${"x".repeat(30)}\n`);
		repository.write("tall.ts", "\n".repeat(10));

		const result = check({
			root: repository.root,
			maxCharacters: 20,
			maxLines: 5,
		});

		expect(result).toEqual({
			ok: false,
			checked: 2,
			violations: [
				{
					path: "tall.ts",
					metric: "lines",
					size: 10,
					limit: 5,
					reason: "limit",
				},
				{
					path: "wide.ts",
					metric: "characters",
					size: 31,
					limit: 20,
					reason: "limit",
				},
			],
			tightenable: [],
			written: false,
			warnings: [],
		});
	});
});
