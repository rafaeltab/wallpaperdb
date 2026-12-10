import type { SyntaxNode, AdaptedRule } from "./contracts.ts";
// Translated from #437 at 7cfe7fc1, scripts/eslint-rules/no-test-retries.mjs.
// The configured traversal follows declaration initializers, not assignments.
import { definition } from "./scope.ts";

const registrations = new Set(["it", "test", "describe", "suite"]);
type RegistrationMember = SyntaxNode["value"];

function registrationMember(access: SyntaxNode): RegistrationMember {
	return access.computed ? access.property.value : access.property.name;
}

function registrationBase(callee: SyntaxNode, members: RegistrationMember[]) {
	while (true) {
		switch (callee.type) {
			case "CallExpression":
				callee = callee.callee;
				break;
			case "TaggedTemplateExpression":
				callee = callee.tag;
				break;
			case "MemberExpression":
				members.push(registrationMember(callee));
				callee = callee.object;
				break;
			default:
				return callee;
		}
	}
}

type Binding = ReturnType<typeof definition>;

function variableInitializer(binding: Binding) {
	return binding?.type === "Variable" ? binding.node.init : undefined;
}

function isImportedRegistration(
	binding: NonNullable<Binding>,
	members: RegistrationMember[],
) {
	return (
		binding.type === "ImportBinding" &&
		binding.parent.source.value === "vitest" &&
		registrations.has(importedRegistrationName(binding.node, members))
	);
}

function importedRegistrationName(
	binding: Extract<NonNullable<Binding>, { type: "ImportBinding" }>["node"],
	members: RegistrationMember[],
) {
	if (binding.type !== "ImportNamespaceSpecifier") return binding.imported.name;
	const member = members.at(-1);
	return typeof member === "string" ? member : "";
}

function optionKey(property: SyntaxNode) {
	return property.computed
		? property.key.value
		: (property.key.name ?? property.key.value);
}

export default {
	name: "test-policy/no-retries",
	meta: {
		messages: {
			retry:
				"Use the shared retry policy. Repair failing tests instead of overriding retries.",
		},
	},
	create(context) {
		const reported = new WeakSet();
		function isRegistration(callee: SyntaxNode): boolean {
			const seen = new Set<SyntaxNode>();
			const members: RegistrationMember[] = [];
			while (!seen.has(callee)) {
				seen.add(callee);
				const base = registrationBase(callee, members);
				if (base.type !== "Identifier") return false;
				const binding = definition(context, base);
				if (!binding) return registrations.has(base.name);
				const initializer = variableInitializer(binding);
				if (!initializer) return isImportedRegistration(binding, members);
				callee = initializer;
			}
			return false;
		}

		function inspectOptions(node: SyntaxNode, seen = new Set<SyntaxNode>()) {
			if (seen.has(node)) return;
			seen.add(node);
			if (node.type === "Identifier") {
				const initializer = variableInitializer(definition(context, node));
				if (initializer) inspectOptions(initializer, seen);
			} else if (node.type === "ObjectExpression") {
				node.properties.forEach((property) => {
					inspectProperty(property, seen);
				});
			}
		}

		function inspectProperty(property: SyntaxNode, seen: Set<SyntaxNode>) {
			if (property.type === "SpreadElement") {
				inspectOptions(property.argument, seen);
				return;
			}
			if (optionKey(property) !== "retry" || reported.has(property)) return;
			reported.add(property);
			context.report({ node: property, messageId: "retry" });
		}

		return {
			CallExpression(node) {
				if (node.arguments.length < 2 || !isRegistration(node.callee)) return;
				for (const argument of node.arguments.slice(1))
					inspectOptions(argument);
			},
		};
	},
} satisfies AdaptedRule;
