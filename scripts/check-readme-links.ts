import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fromMarkdown } from "mdast-util-from-markdown";
import { visit } from "unist-util-visit";

export function readmeLinkErrors(root: string, readme: string): string[] {
	const tree = fromMarkdown(readFileSync(readme, "utf8"));
	const references = new Set<string>();
	visit(tree, (node) => {
		if (node.type === "linkReference" || node.type === "imageReference") {
			references.add(node.identifier);
		}
	});

	const errors: string[] = [];
	visit(tree, (node) => {
		if (node.type === "definition") {
			// CommonMark uses the first definition for a referenced label.
			if (!references.delete(node.identifier)) return;
		} else if (node.type !== "link" && node.type !== "image") {
			return;
		}
		const url = node.url;
		if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(url)) return;
		const [pathname] = url.split(/[?#]/, 1);
		if (!pathname) return;

		// Resolve repository-root links and document-relative links as GitHub does.
		let filePath = pathname;
		try {
			filePath = decodeURIComponent(pathname);
		} catch {
			// A literal percent in a tracked file name is valid.
		}
		const target = filePath.startsWith("/")
			? resolve(root, `.${filePath}`)
			: resolve(dirname(readme), filePath);
		const local = relative(root, target);
		if (local === ".." || local.startsWith(`..${sep}`)) return;
		if (!existsSync(target)) {
			errors.push(
				`${relative(root, readme)}:${node.position?.start.line}: ${url}`,
			);
		}
	});
	return errors;
}

export function workspaceReadmeErrors(): string[] {
	const root = resolve(import.meta.dirname, "..");
	const workspaces: { path: string }[] = JSON.parse(
		execFileSync("pnpm", ["list", "--recursive", "--depth=-1", "--json"], {
			cwd: root,
			encoding: "utf8",
		}),
	);
	return workspaces.flatMap((workspace) => {
		const readme = join(workspace.path, "README.md");
		return existsSync(readme) ? readmeLinkErrors(root, readme) : [];
	});
}

if (import.meta.main) {
	const errors = workspaceReadmeErrors();
	if (errors.length > 0) {
		console.error(errors.join("\n"));
		process.exitCode = 1;
	}
}
