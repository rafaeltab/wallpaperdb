import { existsSync, readFileSync, statSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { functionalDetailTests } from "./helpers/tags.ts";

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
