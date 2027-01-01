import { expect, test } from "vitest";
import { functionalDetailTests } from "./helpers/tags.ts";
import { type Diagnostic, type LintCase, lint } from "./lint.ts";

const adapter = "apps/asset/src/adapters/events/consumer.ts";
const gatewayAdapter = "apps/gateway/src/adapters/events/index.ts";
const testFile = "apps/asset/test/events.test.ts";

interface NatsCase {
	label: string;
	filename: string;
	source: string;
	advice?: readonly string[];
	expectedCount?: number;
}

const rejected: readonly NatsCase[] = [
	{
		label: "ordered_consumer: true in consumer config",
		filename: adapter,
		source:
			'export const cfg = { durable_name: "worker", ordered_consumer: true };\n',
		advice: [
			"Ordered consumers",
			"AckPolicy.Explicit",
			"biome-ignore lint/plugin/noUnsafeNatsJetstream:",
		],
	},
	{
		label: "quoted ordered_consumer: true",
		filename: adapter,
		source: 'export const cfg = { "ordered_consumer": true };\n',
		advice: ["Ordered consumers"],
	},
	{
		label: "ordered: true in consumer config with sibling consumer keys",
		filename: adapter,
		source:
			'export const cfg = { durable_name: "worker", ordered: true };\n',
		advice: ["Ordered consumers"],
	},
	{
		label: "ordered: true passed directly to js.consumers.get",
		filename: adapter,
		source:
			'export function sub(js: { consumers: { get: (...a: unknown[]) => unknown } }) { return js.consumers.get("WALLPAPER", { ordered: true }); }\n',
		advice: ["Ordered consumers"],
		expectedCount: 2,
	},
	{
		label: "1-arg js.consumers.get(stream) ordered consumer",
		filename: adapter,
		source:
			'export function sub(js: { consumers: { get: (...a: unknown[]) => unknown } }) { return js.consumers.get("WALLPAPER"); }\n',
		advice: ["Ordered consumers"],
	},
	{
		label: "2-arg js.consumers.get(stream, opts) ordered consumer",
		filename: adapter,
		source:
			'export function sub(js: { consumers: { get: (...a: unknown[]) => unknown } }) { return js.consumers.get("WALLPAPER", { filterSubjects: "wallpaper.>" }); }\n',
		advice: ["Ordered consumers"],
	},
	{
		label: "js.consumers.ordered(stream) ordered consumer",
		filename: adapter,
		source:
			'export function sub(js: { consumers: { ordered: (...a: unknown[]) => unknown } }) { return js.consumers.ordered("WALLPAPER"); }\n',
		advice: ["Ordered consumers"],
	},
	{
		label: "legacy consumerOpts().orderedConsumer()",
		filename: adapter,
		source:
			"export function sub(opts: { orderedConsumer: () => unknown }) { return opts.orderedConsumer(); }\n",
		advice: ["Ordered consumers"],
	},
	{
		label: "ordered: true passed directly to js.subscribe",
		filename: adapter,
		source:
			'export function sub(js: { subscribe: (...a: unknown[]) => unknown }) { return js.subscribe("events.>", { ordered: true }); }\n',
		advice: ["Ordered consumers"],
	},
	{
		label: "AckPolicy.None",
		filename: adapter,
		source:
			"export function cfg(AckPolicy: { None: string }) { return { ack_policy: AckPolicy.None }; }\n",
		advice: ["AckPolicy.Explicit", "AckPolicy.None"],
	},
	{
		label: "AckPolicy.All",
		filename: adapter,
		source:
			"export function cfg(AckPolicy: { All: string }) { return { ack_policy: AckPolicy.All }; }\n",
		advice: ["AckPolicy.Explicit", "AckPolicy.All"],
	},
	{
		label: 'string literal ack_policy: "none"',
		filename: adapter,
		source: 'export const cfg = { ack_policy: "none" };\n',
		advice: ["AckPolicy.Explicit"],
	},
	{
		label: 'string literal ack_policy: "all"',
		filename: adapter,
		source: 'export const cfg = { ack_policy: "all" };\n',
		advice: ["AckPolicy.Explicit"],
	},
	{
		label: "bare message.nak() with 0 arguments",
		filename: gatewayAdapter,
		source:
			"export function fail(message: { nak: (delay?: number) => void }) { message.nak(); }\n",
		advice: [
			"Bare `.nak()`",
			"message.nak(delayMs)",
			"biome-ignore lint/plugin/noUnsafeNatsJetstream:",
		],
	},
	{
		label: "optional-chained bare message?.nak()",
		filename: gatewayAdapter,
		source:
			"export function fail(message?: { nak: (delay?: number) => void }) { message?.nak(); }\n",
		advice: ["Bare `.nak()`"],
	},
	{
		label: "backoff in consumer config with sibling consumer keys",
		filename: adapter,
		source:
			'export const cfg = { durable_name: "worker", backoff: [1000, 5000] };\n',
		advice: ["backoff", "message.nak(delayMs)"],
	},
	{
		label: "shorthand backoff in consumer config",
		filename: adapter,
		source:
			'export function cfg(backoff: number[]) { return { durable_name: "worker", backoff }; }\n',
		advice: ["backoff", "message.nak(delayMs)"],
	},
	{
		label: "backoff passed directly to manager.consumers.add",
		filename: adapter,
		source:
			'export function add(manager: { consumers: { add: (...a: unknown[]) => unknown } }) { return manager.consumers.add("STREAM", { backoff: [1000] }); }\n',
		advice: ["backoff", "message.nak(delayMs)"],
	},
	{
		label: "positive max_deliver in consumer config",
		filename: adapter,
		source:
			'export const cfg = { durable_name: "worker", max_deliver: 5 };\n',
		advice: ["max_deliver", "max_deliver: -1", "quarantine"],
	},
	{
		label: "zero max_deliver in consumer config",
		filename: adapter,
		source: 'export const cfg = { max_deliver: 0 };\n',
		advice: ["max_deliver"],
	},
	{
		label: "dynamic max_deliver variable",
		filename: adapter,
		source:
			"export function cfg(limit: number) { return { max_deliver: limit }; }\n",
		advice: ["max_deliver"],
	},
	{
		label: "shorthand max_deliver in consumer config",
		filename: adapter,
		source:
			"export function cfg(max_deliver: number) { return { max_deliver }; }\n",
		advice: ["max_deliver"],
	},
	{
		label: "message.term() with 0 arguments",
		filename: adapter,
		source:
			"export function drop(message: { term: (reason?: string) => void }) { message.term(); }\n",
		advice: [".term()", "quarantine", "PubAck"],
	},
	{
		label: "message.term(reason) with argument",
		filename: adapter,
		source:
			'export function drop(message: { term: (reason?: string) => void }) { message.term("poison"); }\n',
		advice: [".term()", "quarantine"],
	},
	{
		label: "RetentionPolicy.Interest",
		filename: adapter,
		source:
			"export function stream(RetentionPolicy: { Interest: string }) { return { retention: RetentionPolicy.Interest }; }\n",
		advice: [
			"RetentionPolicy.Interest",
			"RetentionPolicy.Limits",
			"biome-ignore lint/plugin/noUnsafeNatsJetstream:",
		],
	},
	{
		label: "RetentionPolicy.Workqueue (nats@2 enum casing)",
		filename: adapter,
		source:
			"export function stream(RetentionPolicy: { Workqueue: string }) { return { retention: RetentionPolicy.Workqueue }; }\n",
		advice: [
			"RetentionPolicy.Workqueue",
			"RetentionPolicy.Limits",
			"biome-ignore lint/plugin/noUnsafeNatsJetstream:",
		],
	},
	{
		label: "RetentionPolicy.WorkQueue (PascalCase alias)",
		filename: adapter,
		source:
			"export function stream(RetentionPolicy: { WorkQueue: string }) { return { retention: RetentionPolicy.WorkQueue }; }\n",
		advice: [
			"RetentionPolicy.Workqueue",
			"RetentionPolicy.Limits",
			"biome-ignore lint/plugin/noUnsafeNatsJetstream:",
		],
	},
	{
		label: 'string literal retention: "interest"',
		filename: adapter,
		source: 'export const stream = { retention: "interest" };\n',
		advice: ["RetentionPolicy.Limits"],
	},
	{
		label: 'string literal retention: "workqueue"',
		filename: adapter,
		source: 'export const stream = { retention: "workqueue" };\n',
		advice: ["RetentionPolicy.Limits"],
	},
	{
		label: "suppression without rationale is rejected",
		filename: adapter,
		source: [
			"// biome-ignore lint/plugin/noUnsafeNatsJetstream",
			"export function drop(message: { term: () => void }) { message.term(); }",
			"",
		].join("\n"),
	},
];

const accepted: readonly NatsCase[] = [
	{
		label:
			"durable pull consumer with AckPolicy.Explicit, max_deliver: -1, RetentionPolicy.Limits, and nak(delay)",
		filename: adapter,
		source: [
			"export function setup(",
			"  AckPolicy: { Explicit: string },",
			"  RetentionPolicy: { Limits: string },",
			"  message: { nak: (delay?: number) => void },",
			") {",
			"  const stream = { retention: RetentionPolicy.Limits };",
			"  const consumer = {",
			'    durable_name: "worker",',
			"    ack_policy: AckPolicy.Explicit,",
			"    max_deliver: -1,",
			"    ordered_consumer: false,",
			"    ordered: false,",
			"  };",
			"  message.nak(1000);",
			"  return { stream, consumer };",
			"}",
			"",
		].join("\n"),
	},
	{
		label: "non-NATS objects using ordered: true or backoff",
		filename: "apps/asset/src/capabilities/example/retry.ts",
		source: [
			'export const httpRetry = { backoff: "exponential", maxAttempts: 3 };',
			"export const listOptions = { ordered: true, limit: 10 };",
			"",
		].join("\n"),
	},
	{
		label: "durable consumer lookup with js.consumers.get(stream, durable)",
		filename: adapter,
		source:
			'export function sub(js: { consumers: { get: (s: string, d: string) => unknown } }, durable: string) { return js.consumers.get("WALLPAPER", durable); }\n',
	},
	{
		label: "documented biome-ignore for legitimate non-replayable stream",
		filename: adapter,
		source: [
			"export function ephemeralStream(RetentionPolicy: { Workqueue: string }) {",
			"  return {",
			"    // biome-ignore lint/plugin/noUnsafeNatsJetstream: Ephemeral work-queue stream intentionally discards after ack",
			"    retention: RetentionPolicy.Workqueue,",
			"  };",
			"}",
			"",
		].join("\n"),
	},
	{
		label: "documented biome-ignore for intentional shutdown bare nak()",
		filename: gatewayAdapter,
		source: [
			"export function shutdown(message: { nak: (delay?: number) => void }) {",
			"  // biome-ignore lint/plugin/noUnsafeNatsJetstream: Shutdown handoff releases buffered message for immediate redelivery",
			"  message.nak();",
			"}",
			"",
		].join("\n"),
	},
	{
		label: "test files are exempt from noUnsafeNatsJetstream",
		filename: testFile,
		source: [
			"export function fixture(",
			"  AckPolicy: { None: string },",
			"  RetentionPolicy: { WorkQueue: string },",
			"  message: { nak: () => void; term: () => void },",
			") {",
			"  message.nak();",
			"  message.term();",
			'  return { ordered_consumer: true, ack_policy: AckPolicy.None, retention: RetentionPolicy.WorkQueue, max_deliver: 3, backoff: [100] };',
			"}",
			"",
		].join("\n"),
	},
];

let cachedDiagnostics: readonly Diagnostic[][] | undefined;
function diagnosticsFor(index: number) {
	if (!cachedDiagnostics) {
		const cases: LintCase[] = [...rejected, ...accepted].map((entry) => ({
			filename: entry.filename,
			source: entry.source,
		}));
		cachedDiagnostics = lint(cases);
	}
	return cachedDiagnostics[index];
}

function natsDiagnostics(diagnostics: readonly Diagnostic[]) {
	return diagnostics.filter(
		(diagnostic) =>
			diagnostic.category === "plugin" &&
			diagnostic.message.startsWith("noUnsafeNatsJetstream:"),
	);
}

test.each(rejected.map((entry, index) => [entry.label, entry, index] as const))(
	"rejects %s",
	functionalDetailTests,
	(_, entry, index) => {
		const matches = natsDiagnostics(diagnosticsFor(index));
		expect(matches).toHaveLength(entry.expectedCount ?? 1);
		for (const fragment of entry.advice ?? []) {
			expect(matches[0].message).toContain(fragment);
		}
	},
);

test.each(
	accepted.map(
		(entry, index) => [entry.label, rejected.length + index] as const,
	),
)("accepts %s", functionalDetailTests, (_, index) => {
	expect(natsDiagnostics(diagnosticsFor(index))).toStrictEqual([]);
});
