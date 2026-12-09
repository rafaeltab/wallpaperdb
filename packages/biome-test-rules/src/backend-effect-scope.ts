export {
	identifierExpressionName,
	memberTargetAndProperty,
	staticMemberPropertyName,
	unquoteStringToken,
	unwrapExpression,
} from "./ast-helpers.ts";

const BACKEND_APP_SOURCE_PATTERN =
	/(?:^|\/)apps\/(?!web(?:\/|$)|web-e2e(?:\/|$))[^/]+\/src\/(.*)$/;
const BACKEND_CAPABILITY_OR_ADAPTER_PATTERN = /^(?:capabilities|adapters)\//;
const TEST_FILE_PATTERN =
	/(?:^|\/)(?:test|tests|specs)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;

function backendSourceRelativePath(filePath: string) {
	const match = BACKEND_APP_SOURCE_PATTERN.exec(filePath.replaceAll("\\", "/"));
	if (!match) return undefined;
	const relativePath = match[1];
	return TEST_FILE_PATTERN.test(relativePath) ? undefined : relativePath;
}

export function isBackendApplicationSource(filePath: string) {
	return backendSourceRelativePath(filePath) !== undefined;
}

export function isBackendCapabilityOrDrivenAdapter(filePath: string) {
	const relativePath = backendSourceRelativePath(filePath);
	return (
		relativePath !== undefined &&
		BACKEND_CAPABILITY_OR_ADAPTER_PATTERN.test(relativePath)
	);
}
