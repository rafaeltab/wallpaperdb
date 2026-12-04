import type {
  FullConfig,
  FullResult,
  Reporter,
  Suite,
  TestCase,
  TestResult,
} from "@playwright/test/reporter";
import { TestExecutionLog } from "@wallpaperdb/vitest-config/test-executions";
import { relative } from "node:path";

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
    if (result.workerIndex === -1 || this.skipped.has(test.id)) return;
    // Playwright's synthetic worker-exit result has no measured elapsed time.
    const workerExited =
      result.duration === 0 &&
      result.errors.some((error) =>
        error.message?.startsWith(
          "Error: worker process exited unexpectedly (",
        ),
      );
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
      duration_ms: workerExited ? null : result.duration,
      outcome: result.status,
      retry: result.retry,
      repeat_index: test.repeatEachIndex,
    });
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
