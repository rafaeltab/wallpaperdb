import {
  devices,
  type PlaywrightTestConfig,
  type ReporterDescription,
} from "@playwright/test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { BASE_USER_AUTH, resolveAuthStorageStatePath } from "./auth-state.ts";
import { buildWebE2EBaseUrl } from "./environment-contract.ts";

type WebE2EEnv = NodeJS.ProcessEnv;

export function buildWebE2EConfig(
  env: WebE2EEnv,
): Pick<
  PlaywrightTestConfig,
  | "expect"
  | "fullyParallel"
  | "forbidOnly"
  | "failOnFlakyTests"
  | "outputDir"
  | "projects"
  | "reporter"
  | "retries"
  | "testDir"
  | "use"
  | "workers"
> {
  const authSetupProjectName = `setup:${BASE_USER_AUTH.name}`;
  const artifacts = env.E2E_ARTIFACTS_DIR;
  const captureDirectory = env.CI_PERFORMANCE_TEST_CAPTURE_DIR;

  const httpBaseUrl = new URL(buildWebE2EBaseUrl(env));
  httpBaseUrl.protocol = "http:";
  httpBaseUrl.hostname = "wallpaperdb-http.test";
  const httpAuthState = join(
    dirname(resolveAuthStorageStatePath(env)),
    "http-base-user.json",
  );
  const httpBrowser = {
    ...devices["Desktop Chrome"],
    baseURL: httpBaseUrl.toString(),
    launchOptions: {
      args: ["--host-resolver-rules=MAP wallpaperdb-http.test 127.0.0.1"],
    },
  };

  return {
    testDir: "./specs",
    fullyParallel: false,
    forbidOnly: true,
    failOnFlakyTests: true,
    workers: 1,
    // Playwright's 5-second default fails on a busy machine.
    expect: { timeout: 15_000 },
    retries: env.CI ? 1 : 0,
    outputDir: artifacts ? join(artifacts, "test-results") : "test-results",
    reporter: [
      ["list"],
      [
        "html",
        {
          open: "never",
          outputFolder: artifacts
            ? join(artifacts, "playwright-report")
            : "playwright-report",
        },
      ],
      ...(captureDirectory
        ? [
            [
              fileURLToPath(
                new URL("./playwright-test-executions.ts", import.meta.url),
              ),
              { directory: captureDirectory },
            ] satisfies ReporterDescription,
          ]
        : []),
    ],
    use: {
      baseURL: buildWebE2EBaseUrl(env),
      screenshot: "only-on-failure",
      trace: "retain-on-failure",
      video: "retain-on-failure",
    },
    projects: [
      {
        name: authSetupProjectName,
        testMatch: /.*\.setup\.ts/,
      },
      {
        name: "chromium",
        dependencies: [authSetupProjectName],
        testIgnore: /.*\.setup\.ts/,
        use: {
          ...devices["Desktop Chrome"],
          storageState: resolveAuthStorageStatePath(env),
        },
      },
      {
        name: "setup:base-user:http",
        testMatch: /.*\.setup\.ts/,
        use: httpBrowser,
        metadata: { authStorageStatePath: httpAuthState },
      },
      {
        name: "chromium:http",
        dependencies: ["setup:base-user:http"],
        testMatch: /upload\.spec\.ts/,
        use: { ...httpBrowser, storageState: httpAuthState },
      },
    ],
  };
}
