// Biome supplies absolute file paths, so workspace files are classified only by
// the part after the innermost apps/<name>/ or packages/<name>/ root, and
// directories above the checkout cannot change their scope. Root-level files
// outside apps/packages reach these rules only through test-file includes.
const WORKSPACE_ROOT_PATTERN = /^(?:.*\/)?((?:apps|packages)\/[^/]+)\/(.*)$/;
const TEST_DIRECTORY_PATTERN = /(?:^|\/)(?:test|tests|specs)\//;
const TEST_FILE_NAME_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const TEST_FIXTURE_WORKSPACE_PATTERN = /^packages\/[^/]*test-fixtures$/;

export interface WorkspacePath {
	/** Workspace root such as `apps/web`, or undefined outside apps/packages. */
	readonly workspace: string | undefined;
	/** Path inside the workspace, or the whole path outside apps/packages. */
	readonly relativePath: string;
}

export function workspacePath(filePath: string): WorkspacePath {
	const normalized = filePath.replaceAll("\\", "/");
	const match = WORKSPACE_ROOT_PATTERN.exec(normalized);
	return match
		? { workspace: match[1], relativePath: match[2] }
		: { workspace: undefined, relativePath: normalized };
}

/** Test files, test directories, and shared test-fixture workspace sources. */
export function isTestCode(filePath: string) {
	const { workspace, relativePath } = workspacePath(filePath);
	return (
		TEST_FILE_NAME_PATTERN.test(relativePath) ||
		TEST_DIRECTORY_PATTERN.test(relativePath) ||
		isTestFixtureSource(workspace, relativePath)
	);
}

export function isTestFixtureSource(
	workspace: string | undefined,
	relativePath: string,
) {
	return (
		workspace !== undefined &&
		TEST_FIXTURE_WORKSPACE_PATTERN.test(workspace) &&
		relativePath.startsWith("src/")
	);
}
