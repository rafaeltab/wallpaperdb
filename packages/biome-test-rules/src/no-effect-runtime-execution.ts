import { ast, defineRule, registerDiagnostic } from "@biomejs/runtime/plugin";
import { memberTargetAndProperty } from "./ast-helpers.ts";
import { isBackendCapabilityOrDrivenAdapter } from "./backend-effect-scope.ts";

const RUNTIME_TARGETS = new Set(["Effect", "Runtime"]);

const DIRECT_RUNNERS = new Set([
	"runPromise",
	"runPromiseWith",
	"runPromiseExit",
	"runPromiseExitWith",
	"runSync",
	"runSyncWith",
	"runSyncExit",
	"runSyncExitWith",
	"runFork",
	"runForkWith",
	"runCallback",
	"runCallbackWith",
]);

export const noEffectRuntimeExecution = defineRule({
	query: ast("JS_STATIC_MEMBER_EXPRESSION", "JS_COMPUTED_MEMBER_EXPRESSION"),
	run(node, context) {
		if (!isBackendCapabilityOrDrivenAdapter(context.filePath)) return;
		const match = memberTargetAndProperty(node);
		if (
			!match ||
			!RUNTIME_TARGETS.has(match.object) ||
			!DIRECT_RUNNERS.has(match.property)
		) {
			return;
		}
		registerDiagnostic(
			node,
			"error",
			`noEffectRuntimeExecution: Direct Effect runtime execution (\`${match.object}.${match.property}\`) is forbidden in backend capabilities and driven adapters because it breaks composition ownership and drops OpenTelemetry trace context. Compose and return an \`Effect\` instead, and execute effects only at driving adapters or composition roots.`,
		);
	},
});
