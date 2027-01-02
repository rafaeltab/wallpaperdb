import { existsSync } from "node:fs";
import { join } from "node:path";
import type { RuleContext } from "@biomejs/runtime/plugin";
import { beforeEach, expect, test } from "vitest";
import { diagnostics, loadRules } from "./biome-boundary.ts";
import { commandTests, functionalDetailTests } from "./helpers/tags.ts";
import { type Diagnostic, lint, lintRepository, repository } from "./lint.ts";

const assetContract = "apps/asset/src/capabilities/delivery/contract.ts";
const assetNestedContract =
	"apps/asset/src/capabilities/delivery/contract/ports.ts";
const factoryContract =
	"packages/factory-capabilities/src/capabilities/plan/contract.ts";
const factoryNestedContract =
	"packages/factory-capabilities/src/capabilities/plan/contract/safety.ts";

function ruleDiagnostics(items: readonly Diagnostic[]) {
	return items.filter(
		(diagnostic) =>
			diagnostic.category === "plugin" &&
			diagnostic.message.startsWith("requireContextServiceKey:"),
	);
}

test(
	"accepts valid direct and curried Context.Service keys in backend contracts",
	functionalDetailTests,
	() => {
		const validCases = [
			{
				filename: assetContract,
				source: [
					"import { Context } from 'effect';",
					"export const AssetDelivery = Context.Service<AssetDelivery>('wallpaperdb.asset.delivery.AssetDelivery');",
					"export class DeliveryStore extends Context.Service<DeliveryStore, { readonly ok: boolean }>()('wallpaperdb.asset.delivery.DeliveryStore') {}",
					"export const TemplateKey = Context.Service<TemplateKey>(`wallpaperdb.asset.delivery.TemplateKey`);",
					"",
				].join("\n"),
			},
			{
				filename: assetNestedContract,
				source: [
					"import { Context } from 'effect';",
					"export const NestedPort = Context.Service<NestedPort>('wallpaperdb.asset.delivery.NestedPort');",
					"",
				].join("\n"),
			},
			{
				filename: factoryContract,
				source: [
					"import { Context } from 'effect';",
					"export const IPlanner = Context.Service<IPlanner>('wallpaperdb.factory.plan.IPlanner');",
					"",
				].join("\n"),
			},
			{
				filename: factoryNestedContract,
				source: [
					"import { Context } from 'effect';",
					"export const PlanningSafety = Context.Service<PlanningSafety>('wallpaperdb.factory.plan.PlanningSafety');",
					"",
				].join("\n"),
			},
			{
				filename: "apps/color-extractor/src/capabilities/analysis/contract.ts",
				source: [
					"import { Context } from 'effect';",
					"export const AnalyzeSource = Context.Service<AnalyzeSource>('wallpaperdb.color-extractor.analysis.AnalyzeSource');",
					"",
				].join("\n"),
			},
			{
				filename: "apps/asset/src/capabilities/analysis-inputs/contract.ts",
				source: [
					"import { Context } from 'effect';",
					"export class AnalysisInputs extends Context.Service<AnalysisInputs, {}>()('wallpaperdb.asset.analysis-inputs.AnalysisInputs') {}",
					"",
				].join("\n"),
			},
			{
				filename: assetContract,
				source: [
					"import { Context } from 'effect';",
					"// biome-ignore lint/plugin/requireContextServiceKey: documented exception",
					"export const Legacy = Context.Service<Legacy>('legacy.key');",
					"",
				].join("\n"),
			},
		];

		const results = lint(validCases);
		for (const [index, entry] of validCases.entries()) {
			expect(ruleDiagnostics(results[index]), entry.filename).toStrictEqual([]);
		}
	},
);

test(
	"rejects invalid Context.Service keys in backend capability contracts",
	functionalDetailTests,
	() => {
		const invalidCases = [
			{
				label: "wrong prefix",
				filename: assetContract,
				source:
					"import { Context } from 'effect';\nexport const Delivery = Context.Service<Delivery>('asset.delivery.Delivery');\n",
				expectedPrefix: "wallpaperdb.asset.delivery.<Name>",
			},
			{
				label: "wrong app segment",
				filename: assetContract,
				source:
					"import { Context } from 'effect';\nexport const Delivery = Context.Service<Delivery>('wallpaperdb.gateway.delivery.Delivery');\n",
				expectedPrefix: "wallpaperdb.asset.delivery.<Name>",
			},
			{
				label: "wrong capability segment",
				filename: assetContract,
				source:
					"import { Context } from 'effect';\nexport const Delivery = Context.Service<Delivery>('wallpaperdb.asset.sources.Delivery');\n",
				expectedPrefix: "wallpaperdb.asset.delivery.<Name>",
			},
			{
				label: "lowercase service name",
				filename: assetContract,
				source:
					"import { Context } from 'effect';\nexport const Delivery = Context.Service<Delivery>('wallpaperdb.asset.delivery.delivery');\n",
				expectedPrefix: "wallpaperdb.asset.delivery.<Name>",
			},
			{
				label: "extra dot segment in service name",
				filename: assetContract,
				source:
					"import { Context } from 'effect';\nexport const Delivery = Context.Service<Delivery>('wallpaperdb.asset.delivery.Delivery.V2');\n",
				expectedPrefix: "wallpaperdb.asset.delivery.<Name>",
			},
			{
				label: "hyphenated service name",
				filename: assetContract,
				source:
					"import { Context } from 'effect';\nexport const Delivery = Context.Service<Delivery>('wallpaperdb.asset.delivery.Asset-Delivery');\n",
				expectedPrefix: "wallpaperdb.asset.delivery.<Name>",
			},
			{
				label: "curried class service with invalid key",
				filename: assetContract,
				source:
					"import { Context } from 'effect';\nexport class Delivery extends Context.Service<Delivery, {}>()('bad-key') {}\n",
				expectedPrefix: "wallpaperdb.asset.delivery.<Name>",
			},
			{
				label:
					"factory capability using package directory name instead of factory",
				filename: factoryContract,
				source:
					"import { Context } from 'effect';\nexport const Plan = Context.Service<Plan>('wallpaperdb.factory-capabilities.plan.Plan');\n",
				expectedPrefix: "wallpaperdb.factory.plan.<Name>",
			},
			{
				label: "nested contract file with wrong key",
				filename: factoryNestedContract,
				source:
					"import { Context } from 'effect';\nexport const Safety = Context.Service<Safety>('wallpaperdb.factory.other.Safety');\n",
				expectedPrefix: "wallpaperdb.factory.plan.<Name>",
			},
			{
				label: "dynamic key variable",
				filename: assetContract,
				source:
					"import { Context } from 'effect';\nconst key = 'wallpaperdb.asset.delivery.Delivery';\nexport const Delivery = Context.Service<Delivery>(key);\n",
				expectedPrefix: "wallpaperdb.asset.delivery.<Name>",
			},
			{
				label: "interpolated template key",
				filename: assetContract,
				source: `import { Context } from 'effect';\nconst name = 'Delivery';\nexport const Delivery = Context.Service<Delivery>(\`wallpaperdb.asset.delivery.\${name}\`);\n`,
				expectedPrefix: "wallpaperdb.asset.delivery.<Name>",
			},
			{
				label: "curried call missing key argument",
				filename: assetContract,
				source:
					"import { Context } from 'effect';\nexport class Delivery extends Context.Service<Delivery, {}>()() {}\n",
				expectedPrefix: "wallpaperdb.asset.delivery.<Name>",
			},
			{
				label: "computed Context['Service'] member call",
				filename: assetContract,
				source:
					"import { Context } from 'effect';\nexport const Delivery = Context['Service']<Delivery>('bad');\n",
				expectedPrefix: "wallpaperdb.asset.delivery.<Name>",
			},
		];

		const results = lint(
			invalidCases.map(({ filename, source }) => ({ filename, source })),
		);
		for (const [index, entry] of invalidCases.entries()) {
			const matches = ruleDiagnostics(results[index]);
			expect(matches, entry.label).toHaveLength(1);
			expect(matches[0].message, entry.label).toContain(entry.expectedPrefix);
		}
	},
);

test(
	"enforces requireContextServiceKey only in backend capability contracts across repository configs",
	commandTests,
	() => {
		const probe =
			"import { Context } from 'effect';\nexport const Probe = Context.Service<Probe>('bad-key');\n";
		const enforced = [
			["apps/asset", "src/capabilities/delivery/contract.ts"],
			["apps/asset", "src/capabilities/delivery/contract/ports.ts"],
			["packages/factory-capabilities", "src/capabilities/plan/contract.ts"],
			[
				"packages/factory-capabilities",
				"src/capabilities/plan/contract/safety.ts",
			],
		] as const;
		const exempt = [
			["apps/asset", "src/capabilities/delivery/implementation.ts"],
			["apps/asset", "src/adapters/delivery/contract.ts"],
			["apps/asset", "test/delivery.test.ts"],
			["apps/web", "src/capabilities/delivery/contract.ts"],
			["packages/connections", "src/capabilities/delivery/contract.ts"],
		] as const;

		const files: Record<string, string> = {};
		for (const [workspaceDir, relativePath] of [...enforced, ...exempt]) {
			expect(existsSync(join(repository, workspaceDir)), workspaceDir).toBe(
				true,
			);
			files[join(workspaceDir, relativePath)] = probe;
		}

		const result = lintRepository(files);
		for (const [workspaceDir, relativePath] of enforced) {
			const filePath = join(workspaceDir, relativePath);
			expect(
				ruleDiagnostics(result.diagnostics.get(filePath) ?? []),
				filePath,
			).toHaveLength(1);
		}
		for (const [workspaceDir, relativePath] of exempt) {
			const filePath = join(workspaceDir, relativePath);
			expect(
				ruleDiagnostics(result.diagnostics.get(filePath) ?? []),
				filePath,
			).toStrictEqual([]);
		}
	},
);

// In-process AST stand-in tests for V8 coverage of rule branches.
const rules = await loadRules();
type CallNode = Parameters<typeof rules.requireContextServiceKey.run>[0];

beforeEach(() => {
	diagnostics.length = 0;
});

function ctx(filePath: string): RuleContext {
	return { filePath } as RuleContext;
}

const contextServiceMember = () => ({
	kind: "JS_STATIC_MEMBER_EXPRESSION",
	object: {
		kind: "JS_IDENTIFIER_EXPRESSION",
		name: { valueToken: "Context" },
	},
	member: { kind: "JS_NAME", valueToken: "Service" },
});

const stringArg = (value?: string) => ({
	kind: "JS_STRING_LITERAL_EXPRESSION",
	valueToken: value === undefined ? undefined : `'${value}'`,
});

const templateArg = (chunks: (string | null)[], tag?: object) => ({
	kind: "JS_TEMPLATE_EXPRESSION",
	tag,
	elements: chunks.map((chunk) =>
		chunk === null
			? { kind: "JS_TEMPLATE_ELEMENT" }
			: { kind: "JS_TEMPLATE_CHUNK_ELEMENT", templateChunkToken: chunk },
	),
});

const call = (callee: object | undefined, args?: object[]) => ({
	kind: "JS_CALL_EXPRESSION",
	callee,
	arguments: args === undefined ? undefined : { args },
});

test.each([
	[
		"valid direct key",
		assetContract,
		call(contextServiceMember(), [
			stringArg("wallpaperdb.asset.delivery.AssetDelivery"),
		]),
		false,
	],
	[
		"valid curried key on Windows path",
		"apps\\asset\\src\\capabilities\\delivery\\contract.ts",
		call(call(contextServiceMember(), []), [
			stringArg("wallpaperdb.asset.delivery.AssetDelivery"),
		]),
		false,
	],
	[
		"valid factory-capabilities key",
		factoryContract,
		call(contextServiceMember(), [stringArg("wallpaperdb.factory.plan.Plan")]),
		false,
	],
	[
		"valid static template key",
		assetContract,
		call(contextServiceMember(), [
			templateArg(["wallpaperdb.asset.delivery.AssetDelivery"]),
		]),
		false,
	],
	[
		"curried inner call with no args",
		assetContract,
		call(contextServiceMember(), []),
		false,
	],
	[
		"unrelated call",
		assetContract,
		call({ kind: "JS_IDENTIFIER_EXPRESSION", name: { valueToken: "other" } }, [
			stringArg("bad"),
		]),
		false,
	],
	[
		"test file inside contract dir",
		"apps/asset/src/capabilities/delivery/contract/ports.test.ts",
		call(contextServiceMember(), [stringArg("bad")]),
		false,
	],
	[
		"non-contract file",
		"apps/asset/src/capabilities/delivery/implementation.ts",
		call(contextServiceMember(), [stringArg("bad")]),
		false,
	],
	[
		"invalid direct key",
		assetContract,
		call(contextServiceMember(), [stringArg("bad")]),
		true,
	],
	[
		"invalid curried key without args",
		assetContract,
		call(call(contextServiceMember(), []), undefined),
		true,
	],
	[
		"spread argument",
		assetContract,
		call(contextServiceMember(), [{ kind: "JS_SPREAD" }]),
		true,
	],
	[
		"string literal without token",
		assetContract,
		call(contextServiceMember(), [stringArg(undefined)]),
		true,
	],
	[
		"tagged template key",
		assetContract,
		call(contextServiceMember(), [
			templateArg(["wallpaperdb.asset.delivery.AssetDelivery"], {
				kind: "JS_IDENTIFIER_EXPRESSION",
			}),
		]),
		true,
	],
	[
		"interpolated template key",
		assetContract,
		call(contextServiceMember(), [
			templateArg(["wallpaperdb.asset.delivery.", null]),
		]),
		true,
	],
	[
		"template chunk with undefined token",
		assetContract,
		call(contextServiceMember(), [
			{
				kind: "JS_TEMPLATE_EXPRESSION",
				elements: [{ kind: "JS_TEMPLATE_CHUNK_ELEMENT" }],
			},
		]),
		true,
	],
	[
		"non-string identifier argument",
		assetContract,
		call(contextServiceMember(), [
			{ kind: "JS_IDENTIFIER_EXPRESSION", name: { valueToken: "key" } },
		]),
		true,
	],
] as const)(
	"in-process requireContextServiceKey: %s",
	functionalDetailTests,
	(_label, filePath, node, shouldReport) => {
		rules.requireContextServiceKey.run(
			node as unknown as CallNode,
			ctx(filePath),
		);
		expect(diagnostics).toHaveLength(shouldReport ? 1 : 0);
	},
);
