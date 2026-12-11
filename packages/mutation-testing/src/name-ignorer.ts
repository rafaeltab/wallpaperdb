// A Stryker ignorer for names that identify telemetry and services. A name is
// not behaviour for a capability test to assert, so mutating it only produces
// surviving mutants. Only the literal is skipped; the call's other arguments
// stay mutated.
import type { Ignorer, NodePath } from "@stryker-mutator/api/ignore";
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
	| { type: "ObjectProperty"; computed: boolean; key: Node }
	| { type: "TemplateLiteral"; expressions: Node[] }
	| { type: "ObjectExpression" | "StringLiteral" };

interface Path {
	node: Node;
	parentPath: Path | null;
}

const metric =
	"Metric\\.(counter|gauge|frequency|histogram|summary|summaryWithTimestamp|timer)";

/**
 * The places that hold a name. A place is the call a literal is passed to and
 * its position there: `Effect.withSpan(1)` for the second argument, and
 * `Metric.counter(1.description)` for that option of the second argument.
 */
const namePlaces = [
	// Every literal argument is part of the message. `logWithLevel` takes a level.
	{ place: /^Effect\.log(?!WithLevel)\w*\(\d+\)$/, reason: "log message" },
	// The data-first form takes the traced effect before the name.
	{ place: /^Effect\.withSpan\([01]\)$/, reason: "span name" },
	{ place: /^Effect\.fn\(0\)$/, reason: "span name" },
	// Variant Generator counts through a helper that takes the metric's name.
	{ place: new RegExp(`^(${metric}|count)\\(0\\)$`), reason: "metric name" },
	{
		place: new RegExp(`^${metric}\\(1\\.description\\)$`),
		reason: "metric description",
	},
	{ place: /^Context\.Service\(0\)$/, reason: "service key" },
];

const identifier = (node: Node) =>
	node.type === "Identifier" ? node.name : undefined;

/**
 * `Effect.fn` for a member call and `count` for a plain one. The second call
 * of `Context.Service<Self>()("key")` has the name of the first, which takes
 * no arguments. A call on what any other call returns has no name.
 */
function calleeName(callee: Node): string | undefined {
	if (callee.type === "CallExpression")
		return callee.arguments.length === 0
			? calleeName(callee.callee)
			: undefined;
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
	if (parent.type === "ObjectProperty" && !parent.computed)
		return place(parentPath, `.${identifier(parent.key)}${option}`);
	return "";
}

/**
 * A string, or a template that only inserts variables. Skipping a literal
 * skips the code inside it, so a template that holds any other code stays
 * mutated.
 */
function isLiteral(node: Node) {
	if (node.type === "StringLiteral") return true;
	return (
		node.type === "TemplateLiteral" &&
		node.expressions.every(({ type }) => type === "Identifier")
	);
}

/** Stryker types the visited path opaquely; it is Babel's path at runtime. */
function isPath(path: NodePath): path is Path {
	return (
		typeof path === "object" &&
		path !== null &&
		"node" in path &&
		"parentPath" in path
	);
}

export const nameIgnorer: Ignorer = {
	shouldIgnore(literal) {
		if (!isPath(literal) || !isLiteral(literal.node)) return undefined;
		const literalPlace = place(literal);
		return namePlaces.find((entry) => entry.place.test(literalPlace))?.reason;
	},
};

export const strykerPlugins = [
	declareValuePlugin(PluginKind.Ignore, "names", nameIgnorer),
];
