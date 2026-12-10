import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	parseArchitectureConfig,
	readPackageScripts,
} from "./lib/architecture-config.ts";

const repo = fileURLToPath(new URL("../", import.meta.url));
const apps = path.join(repo, "apps");
const errors: string[] = [];
let checked = 0;

for (const entry of fs.readdirSync(apps, { withFileTypes: true })) {
	if (!entry.isDirectory()) continue;
	const application = path.join(apps, entry.name);
	const packageFile = path.join(application, "package.json");
	const configFile = path.join(application, "quality.config.json");
	const capabilitiesPath = path.join(application, "src", "capabilities");
	const hasDockerfile = fs.existsSync(path.join(application, "Dockerfile"));
	const hasCapabilities = fs.existsSync(capabilitiesPath);
	const hasQualityConfig = fs.existsSync(configFile);
	const packageInfo = fs.existsSync(packageFile)
		? readPackageScripts(packageFile)
		: undefined;
	const hasLintArchitectureScript =
		packageInfo?.valid === true &&
		packageInfo.scripts?.["lint:architecture"] !== undefined;

	if (
		!hasDockerfile &&
		!hasCapabilities &&
		!hasQualityConfig &&
		!hasLintArchitectureScript
	) {
		continue;
	}

	checked++;
	if (hasCapabilities && !fs.statSync(capabilitiesPath).isDirectory()) {
		errors.push(`${entry.name}: src/capabilities must be a directory`);
	}
	if (!fs.existsSync(packageFile) || !hasQualityConfig) {
		errors.push(
			`${entry.name}: backend application requires package.json and quality.config.json`,
		);
		continue;
	}
	if (!packageInfo?.valid) {
		errors.push(
			`${entry.name}: package.json must be a valid JSON object with a scripts map`,
		);
	} else if (
		packageInfo.scripts?.["lint:architecture"] !==
		`wallpaperdb-check-architecture apps/${entry.name}`
	) {
		errors.push(
			`${entry.name}: backend application requires lint:architecture using the shared checker`,
		);
	}
	const parsedConfig = parseArchitectureConfig(entry.name, configFile);
	errors.push(...parsedConfig.errors);
}

if (errors.length > 0) {
	console.error(errors.join("\n"));
	process.exitCode = 1;
} else {
	const label = checked === 1 ? "backend application" : "backend applications";
	console.log(`Architecture checks configured for ${checked} ${label}.`);
}
