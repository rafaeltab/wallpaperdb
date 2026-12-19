import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import {
	check,
	defineConfig,
	LimitFileSizeError,
	loadConfig,
} from "../src/index.ts";
import { temporaryRepository } from "./helpers/repository.ts";
import { packageInterfaceTests } from "./helpers/tags.ts";

const settings = '{ "maxLines": 2, "files": ["src/*.ts"] }';

/** Each config format, holding the same settings. */
const configs: [string, string][] = [
	[
		"limit-file-size.config.ts",
		`const config: { maxLines: number; files: string[] } = ${settings};\nexport default config;\n`,
	],
	[
		"limit-file-size.config.mts",
		`const config: object = ${settings};\nexport default config;\n`,
	],
	[
		"limit-file-size.config.cts",
		`const config: object = ${settings};\nmodule.exports = config;\n`,
	],
	["limit-file-size.config.js", `export default ${settings};\n`],
	["limit-file-size.config.mjs", `export default ${settings};\n`],
	["limit-file-size.config.cjs", `module.exports = ${settings};\n`],
	["limit-file-size.config.json", `${settings}\n`],
	[
		"limit-file-size.config.jsonc",
		'{\n  // Lines only.\n  "maxLines": 2, /* for now */\n  "files": ["src/*.ts",],\n}\n',
	],
];

describe("loading the config", packageInterfaceTests, () => {
	test.for(configs)(
		"%s is found from a subdirectory and gives the same result",
		async ([name, content], t) => {
			const repository = temporaryRepository(t);
			repository.write(name, content);
			repository.write("src/small.ts", "a\n");
			repository.write("src/large.ts", "a\nb\nc\n");
			repository.write("src/large.md", "a\nb\nc\n");

			const loaded = await loadConfig({
				cwd: path.join(repository.root, "src"),
			});

			expect(loaded).toEqual({
				path: path.join(repository.root, name),
				root: repository.root,
				config: { maxLines: 2, files: ["src/*.ts"] },
			});
			expect(check({ ...loaded?.config, root: loaded?.root })).toEqual({
				ok: false,
				checked: 2,
				violations: [
					{
						path: "src/large.ts",
						metric: "lines",
						size: 3,
						limit: 2,
						reason: "limit",
					},
				],
				tightenable: [],
				written: false,
				warnings: [],
			});
		},
	);

	test.for<[string, string, object]>([
		[
			"a line comment holding a bracket",
			'{ "files": ["a", // see [x]\n "b"], "maxLines": 1 }',
			{ files: ["a", "b"], maxLines: 1 },
		],
		[
			"block comments after a comma and before a brace",
			'{ "maxLines": 1, /* x */ "maxCharacters": 2 /* y */ }',
			{ maxLines: 1, maxCharacters: 2 },
		],
		[
			"a comment holding a brace",
			'{ "maxLines": 1,\n// }\n"maxCharacters": 2 }',
			{ maxLines: 1, maxCharacters: 2 },
		],
		[
			"comment markers inside strings",
			'{ "files": ["//*", "/*x*/",], "maxLines": 1, }',
			{ files: ["//*", "/*x*/"], maxLines: 1 },
		],
	])("JSONC keeps the commas around %s", async ([, content, config], t) => {
		const repository = temporaryRepository(t);
		repository.write("limit-file-size.config.jsonc", content);

		const loaded = await loadConfig({ cwd: repository.root });

		expect(loaded?.config).toEqual(config);
	});

	test("an explicit path is loaded instead of the nearest config", async (t) => {
		const repository = temporaryRepository(t);
		repository.write("limit-file-size.config.json", '{ "maxLines": 1 }');
		repository.write("configs/strict.json", '{ "maxLines": 5 }');

		const loaded = await loadConfig({
			cwd: repository.root,
			path: "configs/strict.json",
		});

		expect(loaded).toEqual({
			path: path.join(repository.root, "configs/strict.json"),
			root: path.join(repository.root, "configs"),
			config: { maxLines: 5 },
		});
	});

	test("a config can include ignored files and skip invalid paths", async (t) => {
		const repository = temporaryRepository(t);
		repository.write(
			"limit-file-size.config.json",
			'{ "maxLines": 1, "files": ["*.ts"], "includeIgnored": true, "ignoreInvalidPaths": true }',
		);
		repository.write(".gitignore", "ignored.ts\n");
		repository.write("ignored.ts", "1\n2\n");
		fs.writeFileSync(
			Buffer.concat([
				Buffer.from(`${repository.root}/bad-`),
				Buffer.from([0xff]),
				Buffer.from(".ts"),
			]),
			"1\n",
		);

		const loaded = await loadConfig({ cwd: repository.root });
		const result = check({ ...loaded?.config, root: loaded?.root });

		expect(result.violations).toEqual([
			{
				path: "ignored.ts",
				metric: "lines",
				size: 2,
				limit: 1,
				reason: "limit",
			},
		]);
		expect(result.warnings).toEqual([
			expect.stringMatching(
				/^Skipped bad-.*\.ts, which is not a valid UTF-8 path$/,
			),
		]);
	});

	test("root is resolved against the config's directory", async (t) => {
		const repository = temporaryRepository(t);
		repository.write(
			"tools/limit-file-size.config.json",
			'{ "maxLines": 1, "root": ".." }',
		);

		const loaded = await loadConfig({
			cwd: path.join(repository.root, "tools"),
		});

		expect(loaded?.root).toBe(repository.root);
	});

	test("no config file gives null", async (t) => {
		const repository = temporaryRepository(t);

		await expect(loadConfig({ cwd: repository.root })).resolves.toBeNull();
	});

	test("defineConfig returns the config it is given", () => {
		const config = { maxLines: 1, baselineFormat: "compact" } as const;

		expect(defineConfig(config)).toBe(config);
	});

	test.for<[string, string, string, RegExp]>([
		[
			"JSON5 syntax",
			"limit-file-size.config.jsonc",
			"{ maxLines: 1 }",
			/not valid JSONC/,
		],
		[
			"an unterminated comment",
			"limit-file-size.config.jsonc",
			'{ "maxLines": 1 /* }',
			/not valid JSONC/,
		],
		[
			"a script that throws",
			"limit-file-size.config.mjs",
			"throw new Error('broken');",
			/Cannot load the config .*broken/,
		],
		[
			"a config that isn't an object",
			"limit-file-size.config.mjs",
			"export default [];",
			/must hold an object/,
		],
		[
			"a setting of the wrong type",
			"limit-file-size.config.mjs",
			"export default { rules: [{ maxLines: 1 }] };",
			/rules\[0\] needs files/,
		],
		[
			"a switch that isn't a boolean",
			"limit-file-size.config.json",
			'{ "includeIgnored": "yes" }',
			/includeIgnored must be true or false/,
		],
	])("%s is a configuration error", async ([, name, content, message], t) => {
		const repository = temporaryRepository(t);
		repository.write(name, content);

		const load = loadConfig({ cwd: repository.root });

		await expect(load).rejects.toThrow(LimitFileSizeError);
		await expect(load).rejects.toThrow(message);
	});

	test("two config files in one directory are a configuration error", async (t) => {
		const repository = temporaryRepository(t);
		repository.write("limit-file-size.config.js", "export default {};");
		repository.write("limit-file-size.config.json", "{}");

		await expect(loadConfig({ cwd: repository.root })).rejects.toThrow(
			/limit-file-size\.config\.js and limit-file-size\.config\.json/,
		);
	});

	test("a missing explicit config is a configuration error", async (t) => {
		const repository = temporaryRepository(t);

		await expect(
			loadConfig({ cwd: repository.root, path: "missing.json" }),
		).rejects.toThrow(/missing\.json doesn't exist/);
	});

	test("an unreadable config is a configuration error", async (t) => {
		const repository = temporaryRepository(t);
		repository.write("limit-file-size.config.json/inside", "");

		await expect(loadConfig({ cwd: repository.root })).rejects.toThrow(
			/Cannot read the config .*limit-file-size\.config\.json/,
		);
	});
});
