import type { GitHub, GraphqlErrorDetail, PullRequest } from '@wallpaperdb/github-sdk';
import { named } from './commit-reads.js';
import type { GitHubSimulation } from './contract.js';
import {
  incompleteReads,
  matchingPullRequests,
  missingPullRequestMessage,
  pageBounds,
  pullRequestNumber,
  queryCost,
} from './reads.js';
import { restPullRequest } from './rest-pull-requests.js';
import { type Answer, answerPages, type Reading, written } from './sdk-answers.js';

type PullRequestOperations = Pick<
  GitHub,
  'readPullRequest' | 'listPullRequests' | 'changePullRequestBase'
>;

/** GitHub's error for a pull request the repository does not have, as the SDK's document asks. */
function missingPullRequest(number: number): GraphqlErrorDetail {
  return {
    type: 'NOT_FOUND',
    message: missingPullRequestMessage(number),
    path: ['repository', 'pullRequest'],
    locations: [{ line: 3, column: 5 }],
    extensions: null,
  };
}

export function pullRequestOperations(
  simulation: GitHubSimulation,
  answer: Answer
): PullRequestOperations {
  return {
    async changePullRequestBase(number, base, options = {}) {
      const [wanted, onto] = [pullRequestNumber(number), named(base, 'A base')];
      return answer('changePullRequestBase', options, () =>
        written(simulation.changePullRequestBase(wanted, onto), (pullRequest) =>
          restPullRequest(simulation, pullRequest)
        )
      );
    },

    async readPullRequest(number, options = {}) {
      const wanted = pullRequestNumber(number);
      return answer('readPullRequest', options, (): Reading<PullRequest> => {
        const pullRequest = simulation.pullRequest(wanted);
        if (!pullRequest) {
          return { failure: { kind: 'graphql-errors', errors: [missingPullRequest(wanted)] } };
        }
        const failure = incompleteReads([{ pullRequest, path: 'repository.pullRequest' }]);
        return failure ? { failure } : { value: pullRequest };
      });
    },

    async listPullRequests({ states, head, base, limit, pageSize, ...options } = {}) {
      const listed = await answerPages(
        answer,
        'listPullRequests',
        options,
        pageBounds(pageSize, limit),
        (start, size) => {
          const matching = matchingPullRequests(simulation.pullRequests(), { states, head, base });
          const entries = matching.slice(start, start + size);
          const failure = incompleteReads(
            entries.map((pullRequest, index) => ({
              pullRequest,
              path: `repository.pullRequests.nodes.${index}`,
            }))
          );
          return failure ? { failure } : { value: { entries, total: matching.length } };
        },
        (size) => queryCost({ pullRequests: size, lists: 1 })
      );
      if (!listed.ok) return listed;
      return {
        ...listed,
        value: { pullRequests: listed.value.entries, totalCount: listed.value.total },
      };
    },
  };
}
