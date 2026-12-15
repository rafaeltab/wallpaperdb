import type { GitHub, GitHubFailure, GitHubResult } from '@wallpaperdb/github-sdk';

const message = 'The answer was lost';

export const lostAnswers: readonly GitHubFailure[] = [
  { kind: 'unavailable', message },
  { kind: 'timeout' },
  { kind: 'cancelled' },
  { kind: 'server-error', status: 502, message },
];

export const undecodableAnswer: GitHubFailure = { kind: 'malformed-response', message };

export function losingFirstWrite(github: GitHub, failure: GitHubFailure): GitHub {
  let lost = false;
  const losing = <Value>(result: GitHubResult<Value>): GitHubResult<Value> => {
    if (lost || !result.ok) return result;
    lost = true;
    return { ok: false, failure, quota: result.quota, scopes: result.scopes };
  };
  return {
    ...github,
    changePullRequestBase: async (...args) => losing(await github.changePullRequestBase(...args)),
    createStack: async (...args) => losing(await github.createStack(...args)),
    addPullRequestsToStack: async (...args) => losing(await github.addPullRequestsToStack(...args)),
  };
}
