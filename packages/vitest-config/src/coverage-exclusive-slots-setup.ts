import type { TestProject } from "vitest/node";
import { setupCoverageSlots } from "./coverage-slots.js";

export function setup(project: TestProject) {
	return setupCoverageSlots(project, "exclusive-integration");
}
