import { describe, it, expect } from "vitest";
import type { User } from "../src/index.js";
import { functionalDetailTests } from "./helpers/tags.js";

describe("User", functionalDetailTests, () => {
  it("should have an id field", () => {
    const user: User = { id: "user_123" };
    expect(user.id).toBe("user_123");
  });
});
