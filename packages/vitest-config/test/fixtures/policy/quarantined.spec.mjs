import { describe, expect, it } from "vitest";

describe("quarantined", {
	tags: ["scope/journey", "boundary/e2e", "status/flaky", "status/quarantined"],
}, () => {
	it("runs only when explicitly selected", () => expect(true).toBe(true));
});
