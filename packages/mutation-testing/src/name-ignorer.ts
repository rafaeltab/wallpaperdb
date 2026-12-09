// A Stryker ignorer for names that identify telemetry and services. Tests do
// not assert them, so mutating them only produces surviving mutants. Only the
// literal is skipped; the call's other arguments stay mutated.
import type { Ignorer } from "@stryker-mutator/api/ignore";
import { declareValuePlugin, PluginKind } from "@stryker-mutator/api/plugin";

/** The Babel nodes this ignorer reads. It passes over every other type. */
type Node =
	| { type: "Identifier"; name: string }
	| {
			type: "MemberExpression";
			computed: boolean;
			object: Node;
			property: Node;
	  }
	| { type: "CallExpression"; callee: Node; arguments: Node[] }
	| { type: "ObjectProperty"; key: Node; value: Node }
	| { type: "ObjectExpression" | "StringLiteral" | "TemplateLiteral" };

interface Path {
	node: Node;
	parentPath: Path | null;
}

/**
 * The places that hold a name. A place is the call a literal is passed to and
 * its position there: `Effect.withSpan(1)` for the second argument, and
 * `Metric.counter(1.description)` for that option of the second argument.
 */
const names = [
	{ place: /^Effect\.log\w*\(\d+\)$/, name: "log message" },
	// The data-first form takes the traced effect before the name.
	{ place: /^Effect\.withSpan\([01]\)$/, name: "span name" },
	{ place: /^Effect\.fn\(0\)$/, name: "span name" },
	// Variant Generator counts through a helper that takes the metric's name.
	{ place: /^(Metric\.\w+|count)\(0\)$/, name: "metric name" },
	{ place: /^Metric\.\w+\(1\.description\)$/, name: "metric description" },
	{ place: /^Context\.Service\(0\)$/, name: "service key" },
];

const identifier = (node: Node) =>
	node.type === "Identifier" ? node.name : undefined;

/**
 * `Effect.fn` for a member call and `count` for a plain one. A curried call
 * such as `Context.Service<Self>()("key")` has the name of its first call.
 */
function calleeName(callee: Node): string | undefined {
	if (callee.type === "CallExpression") return calleeName(callee.callee);
	if (callee.type !== "MemberExpression" || callee.computed)
		return identifier(callee);
	return `${identifier(callee.object)}.${identifier(callee.property)}`;
}

/** The place of a node, or nothing when it is not passed to a call. */
function place({ node, parentPath }: Path, option = ""): string {
	if (!parentPath) return "";
	const parent = parentPath.node;
	if (parent.type === "CallExpression")
		return `${calleeName(parent.callee)}(${parent.arguments.indexOf(node)}${option})`;
	if (parent.type === "ObjectExpression") return place(parentPath, option);
	if (parent.type === "ObjectProperty" && parent.value === node)
		return place(parentPath, `.${identifier(parent.key)}${option}`);
	return "";
}

const literals = new Set(["StringLiteral", "TemplateLiteral"]);

export const nameIgnorer: Ignorer = {
	shouldIgnore(path) {
		const literal = path as Path;
		if (!literals.has(literal.node.type)) return undefined;
		const literalPlace = place(literal);
		return names.find((entry) => entry.place.test(literalPlace))?.name;
	},
};

export const strykerPlugins = [
	declareValuePlugin(PluginKind.Ignore, "names", nameIgnorer),
];
