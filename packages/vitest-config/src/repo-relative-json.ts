import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

interface FileCoverage {
	path: string;
	s: Record<string, number>;
	f: Record<string, number>;
	b: Record<string, number[]>;
}

interface ReportContext {
	getTree(kind: "flat"): {
		visit(visitor: {
			onDetail(node: {
				getFileCoverage(): { toJSON(): FileCoverage };
			}): void;
		}): void;
	};
	writer: {
		writeFile(name: string): { write(text: string): void; close(): void };
	};
}

function workspaceRoot(directory: string): string {
	for (let current = directory; ; current = dirname(current)) {
		if (existsSync(join(current, "pnpm-workspace.yaml"))) return current;
		if (dirname(current) === current) return directory;
	}
}

function rejectNegativeCounts(file: FileCoverage, path: string) {
	for (const [kind, counters] of [
		["statement", file.s],
		["function", file.f],
		["branch", file.b],
	] as const) {
		for (const [id, counter] of Object.entries(counters)) {
			const counts = Array.isArray(counter) ? counter : [counter];
			const index = counts.findIndex((count) => count < 0);
			if (index !== -1) {
				const arm = kind === "branch" ? ` arm ${index + 1}` : "";
				throw new Error(
					`Negative coverage count in ${path}, ${kind} ${id}${arm}: ${counts[index]}\n` +
						"Check for an existing WallpaperDB GitHub issue or Biome rule for this syntax. " +
						"If neither exists, file a WallpaperDB issue and try equivalent syntax. See docs/coverage.md.",
				);
			}
		}
	}
}

export default class RepoRelativeJson {
	constructor(private readonly options: { projectRoot: string }) {}

	execute(context: ReportContext) {
		const root = workspaceRoot(this.options.projectRoot);
		const files = new Map<string, FileCoverage>();
		context.getTree("flat").visit({
			onDetail(node) {
				const file = node.getFileCoverage().toJSON();
				const path = relative(root, file.path);
				if (
					!path ||
					path === ".." ||
					path.startsWith(`..${sep}`) ||
					isAbsolute(path)
				)
					throw new Error(
						`Coverage path is outside the repository: ${file.path}`,
					);
				const portable = path.split(sep).join("/");
				rejectNegativeCounts(file, portable);
				files.set(portable, { ...file, path: portable });
			},
		});
		const writer = context.writer.writeFile("coverage-final.json");
		writer.write(JSON.stringify(Object.fromEntries(files)));
		writer.close();
	}
}
