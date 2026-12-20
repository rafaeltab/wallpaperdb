import { createGitHub, type GitHub, type GitHubConfig } from '@wallpaperdb/github-sdk';

/** The repository and Project that Factory works on. */
export type GitHubTarget = Pick<GitHubConfig, 'owner' | 'repository' | 'project'>;

export function githubClient(
  access: { baseUrl: string; token: string },
  target: GitHubTarget
): GitHub {
  return createGitHub({ ...access, ...target });
}
