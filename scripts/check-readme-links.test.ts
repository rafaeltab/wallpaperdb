import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
	readmeLinkErrors,
	workspaceReadmeErrors,
} from "./check-readme-links.ts";
import { functionalDetailTests } from "./test-tags.ts";

test(
	"workspace README links resolve in the checkout",
	functionalDetailTests,
	() => {
		expect(workspaceReadmeErrors()).toEqual([]);
	},
);

// classification/uncertain: detail/unit — reads and writes temp files on the real filesystem, which the glossary lists as infrastructure; is driven-adapter/integration the better fit?
test(
	"resolves rendered Markdown file links relative to the README and reports missing targets",
	functionalDetailTests,
	(t) => {
		const root = mkdtempSync(join(tmpdir(), "readme-links-"));
		t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
		const workspace = join(root, "apps", "example");
		mkdirSync(workspace, { recursive: true });
		writeFileSync(join(workspace, "screen (1).png"), "");
		writeFileSync(join(root, "Makefile"), "");

		const readme = join(workspace, "README.md");
		writeFileSync(
			readme,
			[
				'![image](<screen (1).png> "Screenshot")',
				"[spaced](screen%20(1).png#part) [local](../example/) [root](/Makefile)",
				"[build][build] and ![other image][image]",
				"",
				"[build]: ../../Makefile",
				"[image]: <screen (1).png>",
				"[unused]: not-linked.txt",
				"[external](https://example.com) [mail](mailto:a@example.com) [anchor](#part)",
				"`[example](absent.ts)`",
				"```md",
				"[example](absent.ts)",
				"```",
				"[HTTP contract](src/http/contract.ts)",
				"![missing][]",
				"",
				"[missing]: deleted.png",
			].join("\n"),
		);
		expect(readmeLinkErrors(root, readme)).toEqual([
			"apps/example/README.md:13: src/http/contract.ts",
			"apps/example/README.md:16: deleted.png",
		]);
	},
);
