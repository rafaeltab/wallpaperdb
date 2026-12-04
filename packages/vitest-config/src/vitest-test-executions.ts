import type { Reporter, TestCase } from "vitest/node";
import { TestExecutionLog } from "./test-executions.js";

export class VitestTestExecutions implements Reporter {
	private readonly directory: string;
	private log?: TestExecutionLog;

	constructor(directory: string) {
		this.directory = directory;
	}

	onTestRunStart() {
		this.log = new TestExecutionLog(this.directory, "vitest-tests.jsonl");
	}

	onTestCaseResult(test: TestCase) {
		const timing = test.diagnostic();
		if (!timing) return;
		const { workerId } = test.module.diagnostic();
		this.log?.record({
			test_id: test.id,
			title: test.fullName,
			file: test.module.relativeModuleId,
			project: test.project.name || null,
			worker: workerId || null,
			start_ms: timing.startTime,
			duration_ms: timing.duration,
			outcome: test.result().state,
			retry_count: timing.retryCount,
			repeat_count: timing.repeatCount,
		});
	}

	onTestRunEnd(
		...[modules, errors, reason]: Parameters<
			NonNullable<Reporter["onTestRunEnd"]>
		>
	) {
		if (reason === "interrupted" || errors.length) return;
		const failedOutsideTest = modules.some(
			(module) =>
				module.errors().length > 0 ||
				Array.from(module.children.allSuites()).some(
					(suite) => suite.errors().length > 0,
				),
		);
		if (!failedOutsideTest) this.log?.finish();
	}
}
