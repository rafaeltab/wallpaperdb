import type {
  FullConfig,
  FullResult,
  Reporter,
  Suite,
  TestCase,
  TestError,
  TestResult,
} from "@playwright/test/reporter";
import { TestExecutionLog } from "@wallpaperdb/vitest-config/test-executions";
import { relative } from "node:path";

// Playwright reports an unexpected worker exit without a stack or elapsed time.
function isWorkerExit(error: TestError) {
  return (
    !error.stack &&
    error.message?.startsWith("Error: worker process exited unexpectedly (")
  );
}

export default class PlaywrightTestExecutions implements Reporter {
  private readonly directory: string;
  private readonly skipped = new Set<string>();
  private root = "";
  private log?: TestExecutionLog;
  private incomplete = false;

  constructor({ directory }: { directory: string }) {
    this.directory = directory;
  }

  onBegin(config: FullConfig, suite: Suite) {
    this.root = config.rootDir;
    this.log = new TestExecutionLog(this.directory, "playwright-tests.jsonl");
    for (const test of suite.allTests()) {
      if (test.expectedStatus === "skipped") this.skipped.add(test.id);
    }
  }

  onTestEnd(test: TestCase, result: TestResult) {
    if (result.workerIndex === -1 || this.skipped.has(test.id)) {
      // Playwright can attach a worker or teardown error to a test that did not run.
      this.incomplete ||=
        result.errors.length > 0 ||
        (result.status !== "passed" && result.status !== "skipped");
      return;
    }
    const workerExited = result.errors.some(isWorkerExit);
    this.incomplete ||= workerExited;
    this.log?.record({
      test_id: test.id,
      title: test.title,
      title_path: test.titlePath(),
      file: relative(this.root, test.location.file),
      project: test.parent.project()?.name ?? null,
      worker: result.workerIndex,
      parallel_index: result.parallelIndex,
      start_ms: result.startTime.getTime(),
      duration_ms:
        workerExited && result.duration === 0 ? null : result.duration,
      outcome: result.status,
      retry: result.retry,
      repeat_index: test.repeatEachIndex,
    });
  }

  onError() {
    this.incomplete = true;
  }

  onEnd(result: FullResult) {
    if (
      !this.incomplete &&
      result.status !== "interrupted" &&
      result.status !== "timedout"
    )
      this.log?.finish();
  }

  printsToStdio() {
    return false;
  }
}
