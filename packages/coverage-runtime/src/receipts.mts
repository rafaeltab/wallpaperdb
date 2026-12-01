import { receiptSchema, reportSchema } from "./json.mjs";
import type { SourceIdentities, TierIdentity, Receipt } from "./contract.mjs";
import { reportInput } from "./report-input.mjs";
import { checkoutIdentity } from "./artifacts.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile, rm } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { coverageMap, publishReports } from "./publish-reports.mjs";
export const hash = (bytes: string | Uint8Array) =>
	createHash("sha256").update(bytes).digest("hex");
const portable = <T,>(value: T, root: string): T =>
	JSON.parse(
		JSON.stringify(value).replaceAll(`${root.replace(/\/$/, "")}/`, "$ROOT/"),
	);
const restored = <T,>(value: T, root: string): T =>
	JSON.parse(
		JSON.stringify(value).replaceAll("$ROOT/", `${root.replace(/\/$/, "")}/`),
	);
export const revision = (root: string) =>
	execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
		encoding: "utf8",
	}).trim();
export async function writeReceipt(
	directory: string,
	root: string,
	row: TierIdentity,
	raw: unknown,
	sourceHashes: SourceIdentities,
) {
	await mkdir(directory, { recursive: true });
	const receipt: Receipt = {
		rawHash: "",
		identity: checkoutIdentity(root),
		id: row.id,
		revision: revision(root),
		coverage: row.coverage,
		passed: true,
		workspace: row.workspace,
		sourceHashes: Object.fromEntries(
			Object.entries(sourceHashes).map(([path, sha]) => [
				relative(root, path),
				sha,
			]),
		),
		raw: raw === null ? null : portable(reportSchema.parse(raw), root),
	};
	receipt.rawHash = hash(JSON.stringify(receipt.raw));
	await writeFile(
		resolve(directory, `${row.id}.json`),
		JSON.stringify(receipt),
	);
}
export async function mergeReceipts(
	root: string,
	expected: TierIdentity[],
	directory = resolve(root, "coverage/receipts"),
	output = resolve(root, "coverage"),
) {
	await mkdir(output, { recursive: true });
	for (const name of await readdir(output))
		if (!["receipts", ".crap-lock"].includes(name))
			await rm(resolve(output, name), { recursive: true, force: true });
	const names = await readdir(directory),
		combined = coverageMap({}),
		workspaces = new Set();
	assert.deepEqual(
		names.filter((n) => n.endsWith(".json")).sort(),
		expected.map((r) => `${r.id}.json`).sort(),
		"Incomplete or unexpected coverage receipts",
	);
	const identity = checkoutIdentity(root);
	for (const row of expected) {
		const receipt = receiptSchema.parse(
			JSON.parse(await readFile(resolve(directory, `${row.id}.json`), "utf8")),
		);
		assert.equal(
			receipt.identity,
			identity,
			"Checkout changed since coverage generation",
		);
		assert.equal(receipt.id, row.id);
		assert.equal(receipt.workspace, row.workspace);
		assert.equal(receipt.coverage, row.coverage);
		assert.equal(receipt.passed, true);
		assert.equal(receipt.revision, revision(root), "Coverage revision changed");
		assert.equal(
			hash(JSON.stringify(receipt.raw)),
			receipt.rawHash,
			"Raw coverage changed",
		);
		for (const [path, expectedHash] of Object.entries(receipt.sourceHashes)) {
			assert.ok(
				!path.startsWith("..") && !path.startsWith("/"),
				"Invalid source identity path",
			);
			assert.equal(
				hash(await readFile(resolve(root, path))),
				expectedHash,
				`Coverage source changed: ${path}`,
			);
		}
		if (row.coverage) {
			assert.ok(receipt.raw, "Missing raw coverage");
			const report = reportInput(
				restored(receipt.raw, root),
				root,
				row.workspace,
			);
			for (const path of Object.keys(report))
				assert.ok(
					receipt.sourceHashes[relative(root, path)],
					`Missing source identity: ${path}`,
				);
			combined.merge(coverageMap(report));
		}
		workspaces.add(receipt.workspace);
	}
	await publishReports(combined.toJSON(), output);
	await writeFile(
		resolve(output, "compiled-manifest.json"),
		JSON.stringify({
			workspaces: [...workspaces],
			reports: expected.map((r) => r.id),
		}),
	);
}
