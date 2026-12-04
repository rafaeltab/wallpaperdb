import { randomUUID } from "node:crypto";
import { appendFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export class TestExecutionLog {
	private readonly runId = randomUUID();
	private readonly filename: string;
	private readonly path: string;
	private readonly marker: string;
	private readonly packageName = process.env.npm_package_name || null;
	private readonly task = process.env.npm_lifecycle_event || null;
	private readonly turboHash = process.env.TURBO_HASH || null;
	private failed = false;

	constructor(directory: string, filename: string) {
		this.filename = filename;
		this.path = join(directory, filename);
		this.marker = join(directory, `.${filename}.${this.runId}.running`);
		this.write(() => writeFileSync(this.marker, ""));
	}

	record(execution: object) {
		this.write(() => {
			const row = {
				run_id: this.runId,
				package: this.packageName,
				task: this.task,
				turbo_hash: this.turboHash,
				...execution,
			};
			// Start at a new line even if another writer left a truncated record.
			appendFileSync(this.path, `\n${JSON.stringify(row)}\n`);
		});
	}

	finish() {
		this.write(() => unlinkSync(this.marker));
	}

	private write(operation: () => void) {
		if (this.failed) return;
		try {
			operation();
		} catch {
			this.failed = true;
			console.error(
				`::warning title=CI performance capture::Could not write ${this.filename}.`,
			);
		}
	}
}
