// Backend code is each backend application's sources. Frontends and shared
// packages stay outside backend scope.
const BACKEND_SOURCE_PATTERN =
	/(?:^|\/)apps\/(?!web(?:\/|$)|web-e2e(?:\/|$))[^/]+\/src\/(.*)$/;
const BACKEND_CAPABILITY_OR_ADAPTER_PATTERN = /^(?:capabilities|adapters)\//;
const TEST_FILE_PATTERN =
	/(?:^|\/)(?:test|tests|specs)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;

function backendSourcePath(filePath: string) {
	const match = BACKEND_SOURCE_PATTERN.exec(filePath.replaceAll("\\", "/"));
	if (!match || TEST_FILE_PATTERN.test(match[1])) return undefined;
	return match[1];
}

export function isBackendApplicationSource(filePath: string) {
	return backendSourcePath(filePath) !== undefined;
}

export function isBackendCapabilityOrDrivenAdapter(filePath: string) {
	const relativePath = backendSourcePath(filePath);
	return (
		relativePath !== undefined &&
		BACKEND_CAPABILITY_OR_ADAPTER_PATTERN.test(relativePath)
	);
}
