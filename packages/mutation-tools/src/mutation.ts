import { existsSync } from "node:fs";
import { join } from "node:path";
import { git } from "./lib/mutation-state.ts";

// Preserve standalone workspace opt-ins, including the existing compatibility
// verification. The maintained repository always uses the staged coordinator.
if (process.argv[2] === "--ci-stage" && process.argv.length === 4) {
	const { executeCiStage } = await import("./lib/mutation-ci-stage.ts");
	await executeCiStage(process.argv[3]);
} else if (
	existsSync(
		join(
			git(process.cwd(), "rev-parse", "--show-toplevel"),
			"mutation.inventory.json",
		),
	)
) {
	const { coordinate } = await import("./lib/mutation-coordinator.ts");
	try {
		process.exitCode = await coordinate();
	} catch (caught) {
		const error = caught as NodeJS.ErrnoException & { status?: number };
		console.error(error.stack);
		process.exitCode = 1;
	}
} else await import("./mutation-single.ts");
