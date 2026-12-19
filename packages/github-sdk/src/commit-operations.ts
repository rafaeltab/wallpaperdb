import { readBranchRefData, readBranchRefDocument } from './branch-ref.js';
import { commitRelation } from './commit-relation.js';
import { comparisonSchema } from './comparison.js';
import type { GitHub, GitHubConfig } from './contract.js';
import { named } from './names.js';
import type { Requests } from './requests.js';

type CommitOperations = Pick<GitHub, 'compareCommits' | 'readCommitRelation' | 'readBranchRef'>;

const missingBranchMessage = (name: string) => `The repository has no branch ${name}.`;

export function commitOperations(requests: Requests, config: GitHubConfig): CommitOperations {
  const repositoryPath = `repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repository)}`;
  const comparisonPath = (base: string, head: string) => {
    const range = [named(base, 'A base'), named(head, 'A head')].map(encodeURIComponent);
    return `${repositoryPath}/compare/${range.join('...')}`;
  };
  return {
    async compareCommits(base, head, options = {}) {
      return requests.rest(
        { method: 'GET', path: comparisonPath(base, head) },
        comparisonSchema,
        options
      );
    },

    async readCommitRelation(base, head, options = {}) {
      return requests.rest(
        { method: 'GET', path: `${comparisonPath(base, head)}?per_page=1` },
        commitRelation,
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
