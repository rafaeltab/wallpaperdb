import { createGitHub, type GitHub } from '@wallpaperdb/github-sdk';

export function githubClient(access: { baseUrl: string; token: string }): GitHub {
  return createGitHub({
    ...access,
    owner: 'rafaeltab',
    repository: 'wallpaperdb',
    project: { owner: 'rafaeltab', number: 7 },
  });
}
