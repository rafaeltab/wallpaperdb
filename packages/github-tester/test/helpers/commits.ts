import type { CommitComparison, GitHubFailure, GitHubResult } from '@wallpaperdb/github-sdk';

export const web = 'https://github.com/octocat/demo';

export const coreFacts = {
  quota: {
    resource: 'core',
    limit: 5000,
    remaining: 4999,
    used: 1,
    resetAt: '2026-01-01T01:00:00.000Z',
    retryAfterSeconds: null,
    graphqlCost: null,
  },
  scopes: ['repo', 'project'],
};

export const describeRejection = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

interface ComparisonSummary {
  readonly status: CommitComparison['status'];
  readonly ahead_by: number;
  readonly behind_by: number;
  readonly mergeBase: string;
  readonly commits: readonly string[];
  readonly files: readonly string[];
}

/** What a test needs to tell comparisons apart. */
export function summary(result: GitHubResult<CommitComparison>): GitHubFailure | ComparisonSummary {
  if (!result.ok) return result.failure;
  const { status, ahead_by, behind_by, merge_base_commit, commits, files } = result.value;
  return {
    status,
    ahead_by,
    behind_by,
    mergeBase: merge_base_commit.sha,
    commits: commits.map(({ sha }) => sha),
    files: files.map(({ filename }) => filename),
  };
}
