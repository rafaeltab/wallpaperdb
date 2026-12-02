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

function isImportedRegistration(
	binding: NonNullable<ReturnType<typeof definition>>,
	members: RegistrationMember[],
) {
	if (
		binding.type !== "ImportBinding" ||
		binding.parent.source.value !== "vitest"
	)
		return false;
	return binding.node.type === "ImportNamespaceSpecifier"
		? registrations.has(members.at(-1) as string)
		: registrations.has(
				binding.node.imported.name ?? binding.node.imported.value,
			);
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
		function isRegistration(
			callee: SyntaxNode,
			seen = new Set<SyntaxNode>(),
			members: RegistrationMember[] = [],
		): boolean {
			if (seen.has(callee)) return false;
			seen.add(callee);
			const base = registrationBase(callee, members);
			if (base.type !== "Identifier") return false;
			const binding = definition(context, base);
			if (!binding) return registrations.has(base.name);
			if (binding.type === "Variable" && binding.node.init)
				return isRegistration(binding.node.init, seen, members);
			return isImportedRegistration(binding, members);
		}
		function inspectOptions(node: SyntaxNode, seen = new Set()) {
			if (seen.has(node)) return;
			seen.add(node);
			if (node.type === "Identifier") {
				const binding = definition(context, node);
				if (binding?.type === "Variable" && binding.node.init)
					inspectOptions(binding.node.init, seen);
			} else if (node.type === "ObjectExpression") {
				for (const property of node.properties) {
					if (property.type === "SpreadElement")
						inspectOptions(property.argument, seen);
					else if (
						(property.computed
							? property.key.value
							: (property.key.name ?? property.key.value)) === "retry" &&
						!reported.has(property)
					) {
						reported.add(property);
						context.report({ node: property, messageId: "retry" });
					}
				}
			}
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
