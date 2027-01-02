// Backend code is each backend application's sources plus the Factory hexagon
// packages split out of apps/factory. Every Factory adapter package is a driven
// adapter as a whole. Factory platform holds the durable-state and process
// infrastructure those adapters share, so it is driven-adapter code like an
// application's shared adapter modules under src/adapters. Frontend, contract,
// fixture, and shared library packages stay outside backend scope.
const BACKEND_SOURCE_ROOTS = [
	{
		pattern: /(?:^|\/)apps\/(?!web(?:\/|$)|web-e2e(?:\/|$))[^/]+\/src\/(.*)$/,
		drivenAdapter: false,
	},
	{
		pattern: /(?:^|\/)packages\/factory-capabilities\/src\/(.*)$/,
		drivenAdapter: false,
	},
	{
		pattern: /(?:^|\/)packages\/factory-(?:adapter-[^/]+|platform)\/src\/(.*)$/,
		drivenAdapter: true,
	},
] as const;
const BACKEND_CAPABILITY_OR_ADAPTER_PATTERN = /^(?:capabilities|adapters)\//;
const BACKEND_CAPABILITY_CONTRACT_PATTERN =
	/^capabilities\/(?:[^/]+\/)*contract(?:\.ts|\/.*\.ts)$/;
const TEST_FILE_PATTERN =
	/(?:^|\/)(?:test|tests|specs)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;

function backendSource(filePath: string) {
	const normalized = filePath.replaceAll("\\", "/");
	for (const root of BACKEND_SOURCE_ROOTS) {
		const match = root.pattern.exec(normalized);
		if (!match) continue;
		const relativePath = match[1];
		if (TEST_FILE_PATTERN.test(relativePath)) return undefined;
		return { relativePath, drivenAdapter: root.drivenAdapter };
	}
	return undefined;
}

export function isBackendApplicationSource(filePath: string) {
	return backendSource(filePath) !== undefined;
}

export function isBackendCapabilityOrDrivenAdapter(filePath: string) {
	const source = backendSource(filePath);
	return (
		source !== undefined &&
		(source.drivenAdapter ||
			BACKEND_CAPABILITY_OR_ADAPTER_PATTERN.test(source.relativePath))
	);
}

export function isBackendCapabilityContract(filePath: string) {
	const source = backendSource(filePath);
	return (
		source !== undefined &&
		!source.drivenAdapter &&
		BACKEND_CAPABILITY_CONTRACT_PATTERN.test(source.relativePath)
	);
}
