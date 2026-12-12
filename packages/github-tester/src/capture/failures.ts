import type { GitHubFailure } from '@wallpaperdb/github-sdk';

export function describeFailure(failure: GitHubFailure): string {
  return 'message' in failure ? `${failure.kind} (${failure.message})` : failure.kind;
}
