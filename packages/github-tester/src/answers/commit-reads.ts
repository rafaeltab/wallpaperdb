import type { CommitComparison, CommitRelation, GitHubFailure } from '@wallpaperdb/github-sdk';

/** GitHub lists at most this many commits of a comparison in one answer. */
const comparedCommitsLimit = 250;
/** GitHub lists at most this many changed files of a comparison and does not say if it left some out. */
const comparedFilesLimit = 300;

export const missingBranchMessage = (name: string) => `The repository has no branch ${name}.`;

/** Rejects what the SDK rejects before it calls GitHub. */
export function named(name: string, subject: string): string {
  if (name !== '') return name;
  throw new RangeError(`${subject} is not empty.`);
}

export function commitRelation({
  ahead_by,
  behind_by,
  merge_base_commit: { sha },
  status,
}: CommitComparison): CommitRelation {
  return { ahead_by, behind_by, merge_base_commit: { sha }, status };
}

/** The comparison as GitHub serves it in one answer, with at most `commits` of its commits. */
export function servedComparison(
  comparison: CommitComparison,
  commits = comparedCommitsLimit
): CommitComparison {
  return {
    ...comparison,
    commits: comparison.commits.slice(0, commits),
    files: comparison.files.slice(0, comparedFilesLimit),
  };
}

/** What the SDK reports for a served comparison that may not hold every commit and file. */
export function incompleteComparison({
  commits,
  total_commits,
  files,
}: CommitComparison): GitHubFailure | null {
  const messages = [
    ...(commits.length < total_commits
      ? ['commits: GitHub holds more commits than it returned']
      : []),
    ...(files.length >= comparedFilesLimit
      ? ['files: GitHub may hold more changed files than it returned']
      : []),
  ];
  return messages.length > 0 ? { kind: 'incomplete-read', message: messages.join('; ') } : null;
}
