import { ast, defineRule, registerDiagnostic } from "@biomejs/runtime/plugin";

export const requireNativeVitestConfig = defineRule({
	query: ast("JS_MODULE"),
	run(module, context) {
		const items = module.items;
		const helpers = new Set<string>();
		const isWeb = /(?:^|\/)apps\/web\/[^/]+$/.test(
			context.filePath.replaceAll("\\", "/"),
		);
		for (const item of items) {
			if (item.kind !== "JS_IMPORT") continue;
			const clause = item.importClause;
			if (clause?.kind !== "JS_IMPORT_NAMED_CLAUSE" || clause.typeToken)
				continue;
			if (
				clause.source?.valueToken?.slice(1, -1) !== "@wallpaperdb/vitest-config"
			)
				continue;
			for (const specifier of clause.namedSpecifiers?.specifiers ?? []) {
				if (
					specifier.kind !== "JS_SHORTHAND_NAMED_IMPORT_SPECIFIER" ||
					specifier.typeToken ||
					specifier.localName?.kind !== "JS_IDENTIFIER_BINDING"
				)
					continue;
				const name = specifier.localName.nameToken;
				if (
					name === "defineNativeConfig" ||
					name === "defineBrowserConfig" ||
					(isWeb && name === "defineWebConfig")
				)
					helpers.add(name);
			}
		}
		const exportsSharedConfig = items.some((item) => {
			if (item.kind !== "JS_EXPORT") return false;
			const clause = item.exportClause;
			if (clause?.kind !== "JS_EXPORT_DEFAULT_EXPRESSION_CLAUSE") return false;
			const call = clause.expression;
			return (
				call?.kind === "JS_CALL_EXPRESSION" &&
				call.callee?.kind === "JS_IDENTIFIER_EXPRESSION" &&
				helpers.has(call.callee.name?.valueToken ?? "")
			);
		});
		if (!exportsSharedConfig)
			registerDiagnostic(
				module,
				"error",
				'requireNativeVitestConfig: Use defineNativeConfig or defineBrowserConfig from "@wallpaperdb/vitest-config". The defineWebConfig helper is reserved for apps/web.',
			);
	},
});

export const noVitestRunnerOverride = defineRule({
	query: ast(
		"JS_PROPERTY_OBJECT_MEMBER",
		"JS_SHORTHAND_PROPERTY_OBJECT_MEMBER",
	),
	run(member) {
		const name = member.name;
		const token =
			name?.kind === "JS_COMPUTED_MEMBER_NAME" &&
			name.expression?.kind === "JS_STRING_LITERAL_EXPRESSION"
				? name.expression.valueToken
				: name?.kind === "JS_LITERAL_MEMBER_NAME"
					? name.value
					: name?.kind === "JS_REFERENCE_IDENTIFIER"
						? name.valueToken
						: undefined;
		const key = token?.replace(/^['"]|['"]$/g, "");
		if (key !== "viteModuleRunner" && key !== "nodeLoader") return;
		registerDiagnostic(
			member,
			"error",
			"noVitestRunnerOverride: Configure the module runner through the shared Vitest config.",
		);
	},
});
