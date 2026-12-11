import { readBranchRefData, readBranchRefDocument } from './branch-ref.js';
import { comparisonSchema } from './comparison.js';
import type { GitHub, GitHubConfig } from './contract.js';
import type { Requests } from './requests.js';

type CommitOperations = Pick<GitHub, 'compareCommits' | 'readBranchRef'>;

function named(name: string, subject: string): string {
  if (name !== '') return name;
  throw new RangeError(`${subject} is not empty.`);
}

const missingBranchMessage = (name: string) => `The repository has no branch ${name}.`;

export function commitOperations(requests: Requests, config: GitHubConfig): CommitOperations {
  const repositoryPath = `repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repository)}`;
  return {
    async compareCommits(base, head, options = {}) {
      const range = [named(base, 'A base'), named(head, 'A head')].map(encodeURIComponent);
      return requests.rest(
        { method: 'GET', path: `${repositoryPath}/compare/${range.join('...')}` },
        comparisonSchema,
        options
      );
    },

    async readBranchRef(name, options = {}) {
      const read = await requests.graphql(
        readBranchRefDocument,
        {
          owner: config.owner,
          name: config.repository,
          qualifiedName: `refs/heads/${named(name, 'A branch name')}`,
        },
        readBranchRefData,
        options
      );
      if (!read.ok) return read;
      const { value, quota, scopes } = read;
      if (value !== null) return { ok: true, value, quota, scopes };
      return {
        ok: false,
        failure: { kind: 'not-found', status: 200, message: missingBranchMessage(name) },
        quota,
        scopes,
      };
    },
  };
}
