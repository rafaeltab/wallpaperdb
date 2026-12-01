import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

interface ReportContext {
	getTree(kind: "flat"): {
		visit(visitor: {
			onDetail(node: {
				getFileCoverage(): { toJSON(): { path: string } };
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

export default class RepoRelativeJson {
	constructor(private readonly options: { projectRoot: string }) {}

	execute(context: ReportContext) {
		const root = workspaceRoot(this.options.projectRoot);
		const files = new Map<string, { path: string }>();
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
				files.set(portable, { ...file, path: portable });
			},
		});
		const writer = context.writer.writeFile("coverage-final.json");
		writer.write(JSON.stringify(Object.fromEntries(files)));
		writer.close();
	}
}
