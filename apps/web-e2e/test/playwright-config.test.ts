import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import {
  BASE_USER_AUTH,
  ensureAuthPersonaBypassesClientTrust,
  resolveAuthCredentials,
} from "../src/auth-state.ts";
import {
  buildIngressOrigin,
  buildWebE2EBaseUrl,
  verifyWebE2EEnvironment,
} from "../src/environment-contract.ts";
import { buildWebE2EConfig } from "../src/playwright-config.ts";
import {
  drivenAdapterIntegrationTests,
  functionalDetailTests,
} from "./helpers/tags.ts";

function createFetchMock(
  implementation: (url: string) => Promise<Response>,
): typeof fetch {
  return vi.fn(async (input: string | URL | Request) =>
    implementation(String(input)),
  ) as typeof fetch;
}

describe("buildWebE2EConfig", functionalDetailTests, () => {
  it("runs serially against the ingress-routed /web base URL by default", () => {
    const config = buildWebE2EConfig({
      INGRESS_PORT: "8120",
    } as NodeJS.ProcessEnv);

    expect(config.fullyParallel).toBe(false);
    expect(config.workers).toBe(1);
    expect(config.use?.baseURL).toBe("http://localhost:8120/web");
    expect(
      config.projects?.find((project) => project.name === "chromium")
        ?.dependencies,
    ).toEqual(["setup:base-user"]);
    expect(
      config.projects?.find((project) => project.name === "chromium")?.use,
    ).toEqual(
      expect.objectContaining({
        storageState: BASE_USER_AUTH.storageStatePath,
      }),
    );
    expect(config.projects?.map((project) => project.name)).toEqual([
      "setup:base-user",
      "chromium",
      "setup:base-user:http",
      "chromium:http",
    ]);
  });

  it("runs only the upload journey on a non-loopback HTTP hostname with its own real login", () => {
    const config = buildWebE2EConfig({
      INGRESS_PORT: "8120",
      E2E_ARTIFACTS_DIR: "/tmp/e2e",
    });
    const setup = config.projects?.find(
      (project) => project.name === "setup:base-user:http",
    );
    const journey = config.projects?.find(
      (project) => project.name === "chromium:http",
    );
    expect(setup?.use?.baseURL).toBe("http://wallpaperdb-http.test:8120/web");
    expect(setup?.metadata?.authStorageStatePath).toBe(
      "/tmp/e2e/.auth/http-base-user.json",
    );
    expect(journey?.dependencies).toEqual(["setup:base-user:http"]);
    expect(String(journey?.testMatch)).toBe(String(/upload\.spec\.ts/));
    expect(journey?.use).toEqual(
      expect.objectContaining({
        baseURL: "http://wallpaperdb-http.test:8120/web",
        storageState: "/tmp/e2e/.auth/http-base-user.json",
        launchOptions: {
          args: ["--host-resolver-rules=MAP wallpaperdb-http.test 127.0.0.1"],
        },
      }),
    );
  });

  it("honors an explicit Playwright base URL override", () => {
    const config = buildWebE2EConfig({
      PLAYWRIGHT_BASE_URL: "http://localhost:9450/web",
      INGRESS_PORT: "8120",
    } as NodeJS.ProcessEnv);

    expect(config.use?.baseURL).toBe("http://localhost:9450/web");
  });

  it("enables one retry in CI and no retries locally", () => {
    const localConfig = buildWebE2EConfig({} as NodeJS.ProcessEnv);
    const ciConfig = buildWebE2EConfig({ CI: "true" } as NodeJS.ProcessEnv);

    expect(localConfig.retries).toBe(0);
    expect(ciConfig.retries).toBe(1);
  });

  it("rejects focused tests and keeps recovered retries failing", () => {
    for (const env of [{}, { CI: "true" }]) {
      const config = buildWebE2EConfig(env);
      expect(config.forbidOnly).toBe(true);
      expect(config.failOnFlakyTests).toBe(true);
    }
  });

  it("retains Playwright failure artifacts in stable workspace paths", () => {
    const config = buildWebE2EConfig({} as NodeJS.ProcessEnv);

    expect(config.outputDir).toBe("test-results");
    expect(config.use).toEqual(
      expect.objectContaining({
        screenshot: "only-on-failure",
        trace: "retain-on-failure",
        video: "retain-on-failure",
      }),
    );
    expect(config.reporter).toEqual([
      ["list"],
      ["html", { open: "never", outputFolder: "playwright-report" }],
    ]);
  });

  it("keeps auth setup isolated from dependent browser specs", () => {
    const config = buildWebE2EConfig({} as NodeJS.ProcessEnv);

    const setupProject = config.projects?.find(
      (project) => project.name === "setup:base-user",
    );
    const chromiumProject = config.projects?.find(
      (project) => project.name === "chromium",
    );

    expect(String(setupProject?.testMatch)).toContain("\\.setup\\.ts");
    expect(String(chromiumProject?.testIgnore)).toContain("\\.setup\\.ts");
  });

  it("writes owned-run browser artifacts directly into its isolated diagnostics directory", () => {
    const config = buildWebE2EConfig({
      E2E_ARTIFACTS_DIR: "/tmp/owned-e2e-diagnostics",
    });
    expect(config.outputDir).toBe("/tmp/owned-e2e-diagnostics/test-results");
    expect(
      config.projects?.find((project) => project.name === "chromium")?.use
        ?.storageState,
    ).toBe("/tmp/owned-e2e-diagnostics/.auth/base-user.json");
    expect(config.reporter).toEqual([
      ["list"],
      [
        "html",
        {
          open: "never",
          outputFolder: "/tmp/owned-e2e-diagnostics/playwright-report",
        },
      ],
    ]);
  });
});

describe(
  "Playwright test execution capture",
  drivenAdapterIntegrationTests,
  () => {
    it.each([
      {
        scenario: "retry",
        partial: false,
        retries: 1,
        summary: /1 flaky/,
        exitCode: 1,
        workerImport: "",
        spec: `test("retries", async ({}, info) => {
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(info.retry).toBe(1);
});
test.skip("never ran", () => {});`,
        expected: [
          {
            title: "retries",
            duration_ms: expect.any(Number),
            outcome: "failed",
            retry: 0,
          },
          {
            title: "retries",
            duration_ms: expect.any(Number),
            outcome: "passed",
            retry: 1,
          },
        ],
      },
      {
        scenario: "worker crash",
        partial: true,
        retries: 1,
        summary: /1 flaky/,
        exitCode: 1,
        workerImport: "",
        spec: `test("worker exits", async ({}, info) => {
  if (info.retry === 0) process.exit(19);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(info.retry).toBe(1);
});`,
        expected: [
          {
            title: "worker exits",
            duration_ms: null,
            outcome: "failed",
            retry: 0,
          },
          {
            title: "worker exits",
            duration_ms: expect.any(Number),
            outcome: "passed",
            retry: 1,
          },
        ],
      },
      ...[
        {
          scenario: "a teardown crash attached to a static skip",
          teardown: "process.exit(19);",
          summary: /1 failed/,
          exitCode: 1,
        },
        {
          scenario: "a teardown exception attached to a static skip",
          teardown: 'throw new Error("teardown failed");',
          summary: /1 failed/,
          exitCode: 1,
        },
        {
          scenario: "a successful teardown attached to a static skip",
          teardown: "",
          summary: /1 passed/,
          exitCode: 0,
        },
      ].map(({ scenario, teardown, summary, exitCode }) => ({
        scenario,
        partial: exitCode === 1,
        retries: 0,
        summary,
        exitCode,
        workerImport: "",
        spec: `test("passes before teardown", async () => {
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(true).toBe(true);
});
test.skip("never ran", () => {});
test.afterAll(() => { ${teardown} });`,
        expected: [
          {
            title: "passes before teardown",
            duration_ms: expect.any(Number),
            outcome: "passed",
            retry: 0,
          },
        ],
      })),
      ...[
        {
          scenario: "worker exit during spec import",
          failure: "process.exit(19);",
        },
        {
          scenario: "exception during spec import",
          failure: 'throw new Error("import failed in the worker");',
        },
      ].map(({ scenario, failure }) => ({
        scenario,
        partial: true,
        retries: 0,
        summary: /1 failed/,
        exitCode: 1,
        spec: `test("passes before a spec import failure", async () => {
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(true).toBe(true);
});`,
        workerImport: `if (process.env.TEST_WORKER_INDEX !== undefined) { ${failure} }
test("never began", () => {});`,
        expected: [
          {
            title: "passes before a spec import failure",
            duration_ms: expect.any(Number),
            outcome: "passed",
            retry: 0,
          },
        ],
      })),
    ])(
      "records Playwright attempts for $scenario and keeps the normal reports",
      ({
        spec,
        expected,
        partial,
        retries,
        summary,
        exitCode,
        workerImport,
      }) => {
        const directory = mkdtempSync(
          join(tmpdir(), "playwright-test-executions-"),
        );
        const cli = fileURLToPath(import.meta.resolve("@playwright/test/cli"));
        const buildConfig = new URL(
          "../src/playwright-config.ts",
          import.meta.url,
        );
        try {
          writeFileSync(
            join(directory, "fixture.config.mjs"),
            `import { buildWebE2EConfig } from ${JSON.stringify(buildConfig.pathname)};
export default {
  ...buildWebE2EConfig(process.env),
  testDir: ".",
  testMatch: "*.spec.mjs",
  projects: [{ name: "fixture" }],
  retries: ${retries},
};
`,
          );
          const testImport = `import { expect, test } from ${JSON.stringify(fileURLToPath(import.meta.resolve("@playwright/test")))};\n`;
          writeFileSync(join(directory, "fixture.spec.mjs"), testImport + spec);
          if (workerImport)
            writeFileSync(
              join(directory, "worker-import.spec.mjs"),
              testImport + workerImport,
            );

          const started = Date.now();
          const result = spawnSync(
            process.execPath,
            [cli, "test", "--config", "fixture.config.mjs"],
            {
              cwd: directory,
              encoding: "utf8",
              timeout: 30_000,
              env: {
                ...process.env,
                CI: "true",
                CI_PERFORMANCE_TEST_CAPTURE_DIR: directory,
                E2E_ARTIFACTS_DIR: directory,
                PLAYWRIGHT_HTML_OUTPUT_DIR: undefined,
                PLAYWRIGHT_HTML_REPORT: undefined,
                TEST_WORKER_INDEX: undefined,
              },
            },
          );
          expect(result.status, result.stderr).toBe(exitCode);
          expect(result.stdout, result.stderr).toMatch(summary);
          expect(
            existsSync(join(directory, "playwright-report/index.html")),
          ).toBe(true);
          const events = readFileSync(
            join(directory, "playwright-tests.jsonl"),
            "utf8",
          )
            .trim()
            .split(/\n+/)
            .map((line) => JSON.parse(line));
          expect(events).toMatchObject(expected);
          expect(
            readdirSync(directory).some(
              (name) =>
                name.startsWith(".playwright-tests.jsonl.") &&
                name.endsWith(".running"),
            ),
          ).toBe(partial);
          for (const event of events) {
            expect(event.project).toBe("fixture");
            expect(event.file).toBe("fixture.spec.mjs");
            expect(event.worker).toBeGreaterThanOrEqual(0);
            expect(event.start_ms).toBeGreaterThanOrEqual(started);
            if (event.duration_ms !== null)
              expect(event.duration_ms).toBeGreaterThan(0);
            expect(
              event.start_ms + (event.duration_ms ?? 0),
            ).toBeLessThanOrEqual(Date.now());
          }
        } finally {
          rmSync(directory, { recursive: true, force: true });
        }
      },
    );
  },
);

describe("auth state contract", functionalDetailTests, () => {
  it("reads the seeded base-user credentials from environment", () => {
    expect(
      resolveAuthCredentials({
        E2E_BASE_TEST_EMAIL: " test.base@example.com ",
        E2E_BASE_TEST_PASSWORD: " secret ",
      } as NodeJS.ProcessEnv),
    ).toEqual({
      email: "test.base@example.com",
      password: "secret",
    });
  });

  it("fails clearly when required auth environment values are missing", () => {
    expect(() =>
      resolveAuthCredentials({
        E2E_BASE_TEST_EMAIL: "",
      } as NodeJS.ProcessEnv),
    ).toThrowError(/E2E_BASE_TEST_EMAIL and E2E_BASE_TEST_PASSWORD/);
  });

  it("enables Clerk client trust bypass for the configured base user", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            {
              id: "user_123",
              bypass_client_trust: false,
              email_addresses: [{ email_address: "test.base@example.com" }],
            },
          ]),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
      );

    await expect(
      ensureAuthPersonaBypassesClientTrust(
        {
          E2E_BASE_TEST_EMAIL: "test.base@example.com",
          E2E_BASE_TEST_PASSWORD: "secret",
          CLERK_SECRET_KEY: "sk_test_123",
        } as NodeJS.ProcessEnv,
        BASE_USER_AUTH,
        fetchMock,
      ),
    ).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "https://api.clerk.com/v1/users?email_address=test.base%40example.com",
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer sk_test_123",
        }),
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "https://api.clerk.com/v1/users/user_123",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ bypass_client_trust: true }),
      }),
    );
  });

  const clerkEnv = {
    E2E_BASE_TEST_EMAIL: "test.base@example.com",
    E2E_BASE_TEST_PASSWORD: "secret",
    CLERK_SECRET_KEY: "sk_test_123",
  } as NodeJS.ProcessEnv;

  it.each([
    ["a non-array body", { data: [] }],
    ["a user without an id", [{ email_addresses: [] }]],
    [
      "a malformed email address",
      [{ id: "user_123", email_addresses: [{ email_address: 42 }] }],
    ],
  ])("reports an unexpected Clerk users response for %s", async (_, body) => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(body), { status: 200 }),
      );

    await expect(
      ensureAuthPersonaBypassesClientTrust(clerkEnv, BASE_USER_AUTH, fetchMock),
    ).rejects.toThrowError(/Clerk users response has an unexpected shape/);
  });

  it("tolerates null optional Clerk user fields when no user matches", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify([
          {
            id: "user_123",
            email_addresses: null,
            bypass_client_trust: null,
          },
        ]),
        { status: 200 },
      ),
    );

    await expect(
      ensureAuthPersonaBypassesClientTrust(clerkEnv, BASE_USER_AUTH, fetchMock),
    ).rejects.toThrowError(/No Clerk user found for test\.base@example\.com/);
  });

  it("enables the bypass when the matching Clerk user reports it as null", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            {
              id: "user_123",
              bypass_client_trust: null,
              email_addresses: [{ email_address: "test.base@example.com" }],
            },
          ]),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
      );

    await expect(
      ensureAuthPersonaBypassesClientTrust(clerkEnv, BASE_USER_AUTH, fetchMock),
    ).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "https://api.clerk.com/v1/users/user_123",
      expect.objectContaining({ method: "PATCH" }),
    );
  });
});

describe("environment contract", functionalDetailTests, () => {
  it("derives the ingress origin from the browser base URL contract", () => {
    expect(
      buildWebE2EBaseUrl({ INGRESS_PORT: "8120" } as NodeJS.ProcessEnv),
    ).toBe("http://localhost:8120/web");
    expect(
      buildIngressOrigin({
        PLAYWRIGHT_BASE_URL: "http://localhost:9450/web",
      } as NodeJS.ProcessEnv),
    ).toBe("http://localhost:9450");
  });

  it("passes when the web app and every ingress-routed service report ready", async () => {
    const fetchMock = createFetchMock(async (url) => {
      if (url === "http://localhost:8120/web") {
        return new Response("<html></html>", { status: 200 });
      }

      if (url.startsWith("http://localhost:8120/") && url.endsWith("/ready")) {
        return new Response('{"ready":true}', { status: 200 });
      }

      throw new Error(`Unexpected URL: ${url}`);
    });

    await expect(
      verifyWebE2EEnvironment(
        { INGRESS_PORT: "8120" } as NodeJS.ProcessEnv,
        fetchMock,
      ),
    ).resolves.toBeUndefined();
  });

  it("prints readiness and health diagnostics when a service is not ready", async () => {
    const fetchMock = createFetchMock(async (url) => {
      if (url === "http://localhost:8120/web") {
        return new Response("<html></html>", { status: 200 });
      }

      if (url === "http://localhost:8120/asset/ready") {
        return new Response('{"ready":false,"reason":"booting"}', {
          status: 503,
        });
      }

      if (url === "http://localhost:8120/asset/health") {
        return new Response('{"status":"degraded"}', { status: 200 });
      }

      if (url.startsWith("http://localhost:8120/") && url.endsWith("/ready")) {
        return new Response('{"ready":true}', { status: 200 });
      }

      throw new Error(`Unexpected URL: ${url}`);
    });

    await expect(
      verifyWebE2EEnvironment(
        { INGRESS_PORT: "8120" } as NodeJS.ProcessEnv,
        fetchMock,
      ),
    ).rejects.toThrowError(
      /asset readiness: http:\/\/localhost:8120\/asset\/ready -> HTTP 503[\s\S]*asset \/ready body: \{"ready":false,"reason":"booting"\}[\s\S]*asset health: http:\/\/localhost:8120\/asset\/health -> HTTP 200[\s\S]*asset \/health body: \{"status":"degraded"\}[\s\S]*make test-e2e PACKAGE=web-e2e/s,
    );
  });

  it("reports web base URL failures before Playwright launches", async () => {
    const fetchMock = createFetchMock(async (url) => {
      if (url === "http://localhost:8120/web") {
        return new Response("gateway timeout", { status: 502 });
      }

      if (url.startsWith("http://localhost:8120/") && url.endsWith("/ready")) {
        return new Response('{"ready":true}', { status: 200 });
      }

      throw new Error(`Unexpected URL: ${url}`);
    });

    await expect(
      verifyWebE2EEnvironment(
        { INGRESS_PORT: "8120" } as NodeJS.ProcessEnv,
        fetchMock,
      ),
    ).rejects.toThrowError(
      /web base URL: http:\/\/localhost:8120\/web -> HTTP 502[\s\S]*web base URL response: gateway timeout/s,
    );
  });
});

describe("workspace commands", functionalDetailTests, () => {
  it("keeps browser E2E out of the default test path while exposing dedicated commands", () => {
    const packageJson = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { scripts: Record<string, string | undefined> };

    expect(packageJson.scripts.test).toBeUndefined();
    expect(packageJson.scripts["test:e2e"]).toBeDefined();
    expect(packageJson.scripts["test:e2e:ui"]).toBeDefined();
    expect(packageJson.scripts["test:unit"]).toBeDefined();
    expect(packageJson.scripts["test:e2e"]).toContain(
      "node --experimental-strip-types ./src/verify-environment.ts &&",
    );
    expect(packageJson.scripts["test:e2e:ui"]).toContain(
      "node --experimental-strip-types ./src/verify-environment.ts &&",
    );
    for (const script of ["test:e2e", "test:e2e:ui", "test:e2e:headed"]) {
      expect(packageJson.scripts[script]).not.toContain("--pass-with-no-tests");
    }
  });

  it("commits two image fixtures for the first authenticated upload flow", () => {
    const fixturePaths = [
      new URL("../fixtures/fixture-a.png", import.meta.url),
      new URL("../fixtures/fixture-b.jpg", import.meta.url),
    ];

    for (const fixturePath of fixturePaths) {
      expect(existsSync(fixturePath)).toBe(true);
      expect(statSync(fixturePath).size).toBeGreaterThan(0);
    }
  });
});
