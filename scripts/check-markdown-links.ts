import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fromMarkdown } from "mdast-util-from-markdown";
import { visit } from "unist-util-visit";

const IGNORED_DIRECTORIES = new Set([
	".claude",
	".coverage-runtime",
	".git",
	".mise",
	".next",
	".nyc_output",
	".output",
	".pnpm-store",
	".repos",
	".sandcastle",
	".turbo",
	".vite",
	"build",
	"coverage",
	"dist",
	"node_modules",
	"playwright-report",
	"test-results",
]);

interface SkillTarget {
	readonly dir: string;
	readonly name: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function toPosixPath(filePath: string): string {
	return sep === "/" ? filePath : filePath.split(sep).join("/");
}

function resolveSkillTarget(
	root: string,
	posixTarget: string,
): SkillTarget | undefined {
	const claudeMatch = /^\.claude\/skills\/([^/]+)(?:\/SKILL\.md)?$/i.exec(
		posixTarget,
	);
	if (claudeMatch?.[1]) {
		return {
			dir: `.claude/skills/${claudeMatch[1]}`,
			name: claudeMatch[1],
		};
	}

	const flatSkillFileMatch = /^\.agents\/skills\/([^/]+)\/SKILL\.md$/i.exec(
		posixTarget,
	);
	if (flatSkillFileMatch?.[1]) {
		return {
			dir: `.agents/skills/${flatSkillFileMatch[1]}`,
			name: flatSkillFileMatch[1],
		};
	}

	const categorizedMatch =
		/^\.agents\/skills\/([^/]+)\/([^/]+)(\/SKILL\.md)?$/i.exec(posixTarget);
	if (categorizedMatch?.[1] && categorizedMatch[2]) {
		const category = categorizedMatch[1];
		const skillName = categorizedMatch[2];
		const hasSkillFile =
			categorizedMatch[3] !== undefined ||
			existsSync(
				join(root, ".agents", "skills", category, skillName, "SKILL.md"),
			);
		if (hasSkillFile) {
			return {
				dir: `.agents/skills/${category}/${skillName}`,
				name: skillName,
			};
		}
		return undefined;
	}

	const flatDirMatch = /^\.agents\/skills\/([^/]+)$/.exec(posixTarget);
	if (
		flatDirMatch?.[1] &&
		existsSync(join(root, ".agents", "skills", flatDirMatch[1], "SKILL.md"))
	) {
		return {
			dir: `.agents/skills/${flatDirMatch[1]}`,
			name: flatDirMatch[1],
		};
	}

	return undefined;
}

function resolveSourceSkillDir(
	root: string,
	posixSource: string,
): string | undefined {
	const categorized = /^\.agents\/skills\/([^/]+)\/([^/]+)\//.exec(posixSource);
	if (
		categorized?.[1] &&
		categorized[2] &&
		existsSync(
			join(
				root,
				".agents",
				"skills",
				categorized[1],
				categorized[2],
				"SKILL.md",
			),
		)
	) {
		return `.agents/skills/${categorized[1]}/${categorized[2]}`;
	}

	const flat = /^\.agents\/skills\/([^/]+)\//.exec(posixSource);
	if (
		flat?.[1] &&
		existsSync(join(root, ".agents", "skills", flat[1], "SKILL.md"))
	) {
		return `.agents/skills/${flat[1]}`;
	}

	return undefined;
}

function readThirdPartySkills(root: string): {
	readonly skills: ReadonlySet<string>;
	readonly errors: readonly string[];
} {
	const lockPath = join(root, "skills-lock.json");
	if (!existsSync(lockPath)) {
		return { skills: new Set(), errors: [] };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(lockPath, "utf8"));
	} catch {
		return {
			skills: new Set(),
			errors: ["skills-lock.json: invalid JSON"],
		};
	}

	if (
		!isRecord(parsed) ||
		!isRecord(parsed.skills) ||
		Array.isArray(parsed.skills)
	) {
		return {
			skills: new Set(),
			errors: [
				'skills-lock.json: expected a JSON object with a "skills" object',
			],
		};
	}

	return {
		skills: new Set(Object.keys(parsed.skills)),
		errors: [],
	};
}

function isExemptThirdPartySkillDirectory(
	root: string,
	posixRelativeDir: string,
	thirdPartySkills: ReadonlySet<string>,
): boolean {
	if (thirdPartySkills.size === 0) return false;

	const categorized = /^\.agents\/skills\/[^/]+\/([^/]+)$/.exec(
		posixRelativeDir,
	);
	if (categorized?.[1] && thirdPartySkills.has(categorized[1])) {
		return true;
	}

	const flat = /^\.agents\/skills\/([^/]+)$/.exec(posixRelativeDir);
	if (
		flat?.[1] &&
		thirdPartySkills.has(flat[1]) &&
		existsSync(join(root, ".agents", "skills", flat[1], "SKILL.md"))
	) {
		return true;
	}

	return false;
}

function collectMaintainedMarkdownFiles(
	root: string,
	thirdPartySkills: ReadonlySet<string>,
): string[] {
	const files: string[] = [];

	const walk = (directory: string) => {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			if (entry.isSymbolicLink()) continue;
			const fullPath = join(directory, entry.name);
			if (entry.isDirectory()) {
				if (IGNORED_DIRECTORIES.has(entry.name)) continue;
				const posixDir = toPosixPath(relative(root, fullPath));
				if (
					isExemptThirdPartySkillDirectory(root, posixDir, thirdPartySkills)
				) {
					continue;
				}
				walk(fullPath);
			} else if (entry.isFile() && /\.md$/i.test(entry.name)) {
				files.push(fullPath);
			}
		}
	};

	walk(root);
	files.sort((left, right) => {
		const leftPath = toPosixPath(relative(root, left));
		const rightPath = toPosixPath(relative(root, right));
		if (leftPath < rightPath) return -1;
		if (leftPath > rightPath) return 1;
		return 0;
	});
	return files;
}

export function markdownLinkErrors(root: string, file: string): string[] {
	const tree = fromMarkdown(readFileSync(file, "utf8"));
	const references = new Set<string>();
	visit(tree, (node) => {
		if (node.type === "linkReference" || node.type === "imageReference") {
			references.add(node.identifier);
		}
	});

	const posixFile = toPosixPath(relative(root, file));
	const sourceSkillDir = resolveSourceSkillDir(root, posixFile);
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
			: resolve(dirname(file), filePath);
		const local = relative(root, target);
		const line = node.position?.start.line;
		if (local === ".." || local.startsWith(`..${sep}`)) {
			errors.push(
				`${posixFile}:${line}: ${url} (link escapes repository root)`,
			);
			return;
		}

		if (!existsSync(target)) {
			errors.push(`${posixFile}:${line}: ${url}`);
			return;
		}

		const posixTarget = toPosixPath(local);
		const skillTarget = resolveSkillTarget(root, posixTarget);
		if (skillTarget && skillTarget.dir !== sourceSkillDir) {
			errors.push(
				`${posixFile}:${line}: ${url} (use \`$${skillTarget.name}\` instead of a Markdown link to a repository skill)`,
			);
		}
	});
	return errors;
}

export function repositoryMarkdownLinkErrors(
	root = resolve(import.meta.dirname, ".."),
): string[] {
	const { skills: thirdPartySkills, errors: lockErrors } =
		readThirdPartySkills(root);
	const files = collectMaintainedMarkdownFiles(root, thirdPartySkills);
	return [
		...lockErrors,
		...files.flatMap((file) => markdownLinkErrors(root, file)),
	];
}

if (import.meta.main) {
	const rootArg = process.argv[2];
	const targetRoot = rootArg
		? resolve(rootArg)
		: resolve(import.meta.dirname, "..");
	const errors = repositoryMarkdownLinkErrors(targetRoot);
	if (errors.length > 0) {
		console.error(errors.join("\n"));
		process.exitCode = 1;
	}
}
