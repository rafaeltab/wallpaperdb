import { describe, expect, it } from "vitest";
import { domainEventRetention } from "../src/schemas/index.js";
import { contractDetailTests } from "./helpers/tags.js";

const day = 24 * 60 * 60 * 1_000_000_000;
const retention = (max_age: number) => domainEventRetention({ name: "WALLPAPER", max_age });

describe("the age limit of domain events", contractDetailTests, () => {
  it("expects seven days", () => {
    expect(retention(7 * day)).toEqual({ state: "expected" });
  });

  it.each([
    [0, "unlimited"],
    [7 * day + 1_000_000, "7d"],
    [30 * day, "30d"],
  ])("reports %i ns as longer", (maxAge, found) => {
    expect(retention(maxAge)).toMatchObject({
      state: "longer",
      attributes: {
        "stream.name": "WALLPAPER",
        "stream.age_limit": found,
        "stream.expected_age_limit": "7d",
      },
    });
  });

  it.each([
    [7 * day - 1_000_000, "7d"],
    [day / 2, "0.5d"],
  ])("reports %i ns as shorter and names both limits", (maxAge, found) => {
    expect(retention(maxAge)).toMatchObject({
      state: "shorter",
      message: expect.stringContaining(
        `WALLPAPER must keep events for at least 7d (found ${found})`
      ),
    });
  });
});
