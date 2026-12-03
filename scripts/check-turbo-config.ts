import { existsSync, readFileSync } from "node:fs";
import ts from "typescript";

const file = existsSync("turbo.json") ? "turbo.json" : "turbo.jsonc";
const { config, error } = ts.parseConfigFileTextToJson(
	file,
	readFileSync(file, "utf8"),
);
if (error) {
	console.error(
		`${file}: ${ts.flattenDiagnosticMessageText(error.messageText, "\n")}`,
	);
	process.exit(1);
}

for (const task of Object.keys(config?.tasks ?? {})) {
	if (!task.includes("#") || task.startsWith("//#")) continue;
	const taskName = task.slice(task.indexOf("#") + 1);
	console.error(
		`${file}: Move "${task}" to the package's turbo.json as "${taskName}".`,
	);
	process.exitCode = 1;
}
