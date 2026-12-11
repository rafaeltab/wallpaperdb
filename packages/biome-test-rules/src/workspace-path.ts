// Biome supplies absolute file paths and no repository root, so files inside
// apps/*, packages/*, and experiments/* workspaces are classified only by the
// part after the innermost workspace root; directories above the checkout cannot
// change their scope. Files of the root scripts, infra, and test directories have
// no workspace segment and keep their full path, so a checkout below a directory
// shaped like a workspace root (for example .../apps/web/) is indistinguishable
// from a file inside that workspace.
const WORKSPACE_ROOT_PATTERN =
	/^(?:.*\/)?((?:apps|packages|experiments)\/[^/]+)\/(.*)$/;
const TEST_DIRECTORY_PATTERN = /(?:^|\/)(?:test|tests|specs)\//;
const TEST_FILE_NAME_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const TEST_FIXTURE_WORKSPACE_PATTERN = /^packages\/[^/]*test-fixtures$/;

export interface WorkspacePath {
	/** Workspace root such as `apps/web`, or undefined for root-level files. */
	readonly workspace: string | undefined;
	/** Path inside the workspace, or the whole path for root-level files. */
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
