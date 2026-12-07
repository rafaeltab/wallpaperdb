import { expect, it } from "vitest";

import { createFileCoverage, type FunctionMapping, type Range } from "../src/index.js";
import { functionalDetailTests } from "./helpers/tags.js";

function range(startLine: number, startColumn: number, endLine: number, endColumn: number): Range {
  return {
    start: { line: startLine, column: startColumn },
    end: { line: endLine, column: endColumn },
  };
}

function coverage(fnMap: Record<string, FunctionMapping>, f: Record<string, number>) {
  return createFileCoverage({
    path: "/MuuriGrid.tsx",
    fnMap,
    f,
    statementMap: {},
    s: {},
    branchMap: {},
    b: {},
  });
}

// Function entries and hit counts from the MuuriGrid unit and browser reports.
// The JSON null end columns have been restored to Infinity by coverage-tools.
const unitInit = {
  name: "(anonymous_4)",
  decl: range(171, 22, 171, 27),
  loc: range(171, 33, 324, 5),
  line: 171,
};
const browserInit = {
  name: "(anonymous_5)",
  decl: range(171, 22, 171, 34),
  loc: range(171, 34, 324, Infinity),
  line: 171,
};
const unitRegister = {
  name: "(anonymous_26)",
  decl: range(344, 4, 344, 5),
  loc: range(344, 78, 382, 5),
  line: 344,
};
const browserRegister = {
  name: "(anonymous_27)",
  decl: range(344, 4, 344, 5),
  loc: range(344, 79, 382, Infinity),
  line: 344,
};

it.each(["unit first", "browser first"])("merges the shifted Muuri callbacks with %s", functionalDetailTests, (order) => {
  const unit = coverage({ 4: unitInit, 26: unitRegister }, { 4: 86, 26: 137 });
  const browser = coverage({ 5: browserInit, 27: browserRegister }, { 5: 8, 27: 8 });
  const [left, right] = order === "unit first" ? [unit, browser] : [browser, unit];

  left.merge(right);

  expect(left.fnMap).toEqual({ 0: unitInit, 1: unitRegister });
  expect(left.f).toEqual({ 0: 94, 1: 145 });
});

it("keeps overlapping functions with different declaration starts separate", functionalDetailTests, () => {
  const otherCallback = {
    ...browserInit,
    decl: range(171, 28, 171, 34),
  };
  const unit = coverage({ 0: unitInit }, { 0: 86 });
  const browser = coverage({ 0: otherCallback }, { 0: 8 });

  unit.merge(browser);

  expect(Object.values(unit.fnMap)).toEqual([unitInit, otherCallback]);
});

it("keeps shifted functions separate when the declaration is ambiguous", functionalDetailTests, () => {
  const anotherCandidate = {
    ...unitInit,
    name: "(anonymous_6)",
    loc: range(171, 35, 324, 9),
  };
  const unit = coverage({ 0: unitInit, 1: anotherCandidate }, { 0: 86, 1: 2 });
  const browser = coverage({ 0: browserInit }, { 0: 8 });

  unit.merge(browser);

  expect(Object.values(unit.fnMap)).toEqual([unitInit, anotherCandidate, browserInit]);
});

it("keeps shifted functions separate from entries that already have exact matches", functionalDetailTests, () => {
  const unit = coverage({ 0: unitInit, 1: browserInit }, { 0: 86, 1: 3 });
  const browser = coverage({ 0: browserInit }, { 0: 8 });

  unit.merge(browser);

  expect(unit.fnMap).toEqual({ 0: unitInit, 1: browserInit });
  expect(unit.f[1]).toBe(11);
});
