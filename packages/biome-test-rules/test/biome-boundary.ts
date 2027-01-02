import { registerHooks } from "node:module";
import type { AnyJsAstNode, Severity } from "@biomejs/runtime/plugin";

export const diagnostics: {
	node: AnyJsAstNode;
	severity: Severity;
	message: string;
}[] = [];

export const ast = (...kinds: string[]) => ({ type: "ast", kinds });
export const semantic = (...kinds: string[]) => ({ type: "semantic", kinds });
export const defineRule = <Rule>(rule: Rule) => rule;
export function registerDiagnostic(
	node: AnyJsAstNode,
	severity: Severity,
	message: string,
) {
	diagnostics.push({ node, severity, message });
}

export async function loadRules() {
	const nativeConfig = new URL(
		"../src/native-vitest-config.ts",
		import.meta.url,
	);
	const coverageBranches = new URL(
		"../src/coverage-branches.ts",
		import.meta.url,
	);
	const capabilityMessages = new URL(
		"../src/capability-messages.ts",
		import.meta.url,
	);
	const noTypeAssertion = new URL(
		"../src/no-type-assertion.ts",
		import.meta.url,
	);
	const noEffectRuntimeExecution = new URL(
		"../src/no-effect-runtime-execution.ts",
		import.meta.url,
	);
	const noPortEffectRequirements = new URL(
		"../src/no-port-effect-requirements.ts",
		import.meta.url,
	);
	const requireEffectLogErrorCause = new URL(
		"../src/require-effect-log-error-cause.ts",
		import.meta.url,
	);
	const noPlainError = new URL("../src/no-plain-error.ts", import.meta.url);
	const noAboutBlankProblemType = new URL(
		"../src/no-about-blank-problem-type.ts",
		import.meta.url,
	);
	const noTestSetTimeout = new URL(
		"../src/no-test-set-timeout.ts",
		import.meta.url,
	);
	const rules = new Set([
		nativeConfig.href,
		coverageBranches.href,
		capabilityMessages.href,
		noTypeAssertion.href,
		noEffectRuntimeExecution.href,
		noPortEffectRequirements.href,
		requireEffectLogErrorCause.href,
		noPlainError.href,
		noAboutBlankProblemType.href,
		noTestSetTimeout.href,
	]);
	const hook = registerHooks({
		resolve(specifier, context, next) {
			if (
				specifier === "@biomejs/runtime/plugin" &&
				rules.has(context.parentURL ?? "")
			)
				return { url: import.meta.url, shortCircuit: true };
			return next(specifier, context);
		},
	});
	try {
		return {
			...(await import("../src/native-vitest-config.ts")),
			...(await import("../src/coverage-branches.ts")),
			...(await import("../src/capability-messages.ts")),
			...(await import("../src/no-type-assertion.ts")),
			...(await import("../src/no-effect-runtime-execution.ts")),
			...(await import("../src/no-port-effect-requirements.ts")),
			...(await import("../src/require-effect-log-error-cause.ts")),
			...(await import("../src/no-plain-error.ts")),
			...(await import("../src/no-about-blank-problem-type.ts")),
			...(await import("../src/no-test-set-timeout.ts")),
		};
	} finally {
		hook.deregister();
	}
}
