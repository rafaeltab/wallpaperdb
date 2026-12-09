import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	checkSharedPackageImport,
	files,
	importPaths,
	type SharedPackageSpec,
} from "./lib/architecture-exports.ts";

const repo = fileURLToPath(new URL("../", import.meta.url));
const apps = path.join(repo, "apps");
const errors: string[] = [];
let checked = 0;

if (fs.existsSync(apps)) {
	for (const entry of fs.readdirSync(apps, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const application = path.join(apps, entry.name);
		if (!fs.existsSync(path.join(application, "Dockerfile"))) continue;
		checked++;
		const packageFile = path.join(application, "package.json");
		const configFile = path.join(application, "quality.config.json");
		if (!fs.existsSync(packageFile) || !fs.existsSync(configFile)) {
			errors.push(
				`${entry.name}: deployable backend requires package.json and quality.config.json`,
			);
			continue;
		}
		const scripts =
			JSON.parse(fs.readFileSync(packageFile, "utf8")).scripts ?? {};
		if (
			scripts["lint:architecture"] !==
			`wallpaperdb-check-architecture apps/${entry.name}`
		) {
			errors.push(
				`${entry.name}: deployable backend requires lint:architecture using the shared checker`,
			);
		}
	}
}

const sharedPackages: SharedPackageSpec[] = [];
const packages = path.join(repo, "packages");
if (fs.existsSync(packages)) {
	for (const entry of fs.readdirSync(packages, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const pkg = path.join(packages, entry.name);
		const configFile = path.join(pkg, "quality.config.json");
		if (!fs.existsSync(configFile)) continue;
		checked++;
		const packageFile = path.join(pkg, "package.json");
		if (!fs.existsSync(packageFile)) {
			errors.push(
				`${entry.name}: capability package with quality.config.json requires package.json`,
			);
			continue;
		}
		const packageJson = JSON.parse(fs.readFileSync(packageFile, "utf8"));
		const scripts = packageJson.scripts ?? {};
		if (
			scripts["lint:architecture"] !==
			`wallpaperdb-check-architecture packages/${entry.name}`
		) {
			errors.push(
				`${entry.name}: capability package requires lint:architecture using the shared checker`,
			);
		}
		if (typeof packageJson.name === "string" && packageJson.name.length > 0) {
			sharedPackages.push({
				name: packageJson.name,
				directory: pkg,
				exports: packageJson.exports,
			});
		}
	}
}

function loadTypeScript(
	candidates: readonly string[],
): typeof import("typescript") {
	for (const candidate of candidates) {
		try {
			return createRequire(candidate)("typescript");
		} catch {
			// Try next candidate resolution root.
		}
	}
	return createRequire(import.meta.url)("typescript");
}

if (sharedPackages.length > 0) {
	const ts = loadTypeScript([
		import.meta.url,
		...sharedPackages.map((pkg) => path.join(pkg.directory, "package.json")),
	]);
	for (const group of ["apps", "packages"]) {
		const groupDir = path.join(repo, group);
		if (!fs.existsSync(groupDir)) continue;
		for (const entry of fs.readdirSync(groupDir, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const workspace = path.join(groupDir, entry.name);
			const targets = sharedPackages.filter(
				(pkg) => pkg.directory !== workspace,
			);
			if (targets.length === 0) continue;
			for (const directoryName of ["src", "test", "scripts"]) {
				const directory = path.join(workspace, directoryName);
				if (!fs.existsSync(directory)) continue;
				for (const filename of files(directory)) {
					const source = ts.createSourceFile(
						filename,
						fs.readFileSync(filename, "utf8"),
						ts.ScriptTarget.Latest,
						true,
					);
					const location = path.relative(repo, filename);
					for (const { specifier } of importPaths(ts, source)) {
						for (const pkg of targets) {
							const violation = checkSharedPackageImport(
								filename,
								specifier,
								pkg,
								location,
								"workspace",
							);
							if (violation) errors.push(violation);
						}
					}
				}
			}
		}
	}
}

if (errors.length > 0) {
	console.error(errors.join("\n"));
	process.exitCode = 1;
} else {
	console.log(
		`Architecture checks configured for ${checked} backend applications and capability packages.`,
	);
}
