import { describe, it, expect, assert } from "vitest";

import { CoverageMap } from "../src/coverage-map.js";
import { CoverageSummary } from "../src/coverage-summary.js";
import * as index from "../src/index.js";
import { functionalDetailTests } from "./helpers/tags.js";

describe("external interface", functionalDetailTests, () => {
  it("exports the FileCoverage constructor", () => {
    expect(index.classes.FileCoverage).toBeTypeOf("function");
  });
  it("allows coverage summary creation", () => {
    const fc = index.createCoverageSummary();
    expect(fc).instanceOf(CoverageSummary);

    const fc2 = index.createCoverageSummary(fc);
    expect(fc2).toBe(fc);
  });
  it("allows coverage map creation", () => {
    const fc = index.createCoverageMap();
    expect(fc).instanceOf(CoverageMap);

    const fc2 = index.createCoverageMap(fc);
    expect(fc2).toBe(fc);
  });
  it("allows file coverage creation", () => {
    const fc = index.createFileCoverage("/path/to/foo.js");
    expect(fc).instanceOf(index.classes.FileCoverage);

    const fc2 = index.createFileCoverage(fc);
    expect(fc2).toBe(fc);
  });
});
