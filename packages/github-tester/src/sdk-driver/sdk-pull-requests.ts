import type {
  GitHub,
  GitHubFailure,
  GraphqlErrorDetail,
  PullRequest,
  PullRequestMerge,
  PullRequestSelection,
  SelectedPullRequest,
} from '@wallpaperdb/github-sdk';
import { named } from '../answers/commit-reads.js';
import {
  incompleteReads,
  incompleteSelection,
  matchingPullRequests,
  missingPullRequestMessage,
  pageBounds,
  pullRequestNumber,
  queryCost,
  reportsMissing,
  selectionCost,
} from '../answers/reads.js';
import { pickFields, selectedPullRequest } from '../answers/selected-pull-requests.js';
import type { GitHubSimulation } from '../contract.js';
import { restPullRequest } from '../http-driver/rest/rest-pull-requests.js';
import { type Answer, answerPages, type Reading, written } from './sdk-answers.js';

type PullRequestOperations = Pick<
  GitHub,
  | 'readPullRequest'
  | 'listPullRequests'
  | 'selectPullRequests'
  | 'readPullRequestMerge'
  | 'changePullRequestBase'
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

function pullRequestMerge(
  simulation: GitHubSimulation,
  pullRequest: PullRequest
): PullRequestMerge {
  const { base, head, html_url, merge_commit_sha, merged, merged_at, number } = restPullRequest(
    simulation,
    pullRequest
  );
  const { defaultBranchRef, nameWithOwner } = simulation.repository();
  return {
    base: {
      ref: base.ref,
      repo: { default_branch: defaultBranchRef?.name ?? base.ref, full_name: nameWithOwner },
    },
    head: { sha: head.sha },
    html_url,
    merge_commit_sha,
    merged,
    merged_at,
    number,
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
        const expects = reportsMissing('repository', 'pullRequest');
        const pullRequest = simulation.pullRequest(wanted);
        if (!pullRequest) {
          const message = `The repository has no pull request ${wanted}.`;
          const failure: GitHubFailure = { kind: 'not-found', status: 200, message };
          return { failure, errors: [missingPullRequest(wanted)], expects };
        }
        const failure = incompleteReads([{ pullRequest, path: 'repository.pullRequest' }]);
        return failure ? { failure, expects } : { value: pullRequest, expects };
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

    async selectPullRequests<Field extends keyof SelectedPullRequest>({
      fields,
      states,
      head,
      base,
      limit,
      pageSize,
      ...options
    }: PullRequestSelection<Field>) {
      if (fields.length === 0) {
        throw new RangeError('Selecting pull requests needs at least one field.');
      }
      const listed = await answerPages(
        answer,
        'selectPullRequests',
        options,
        pageBounds(pageSize, limit),
        (start, size) => {
          const matching = matchingPullRequests(simulation.pullRequests(), { states, head, base });
          const served = [...matching].reverse().slice(start, start + size);
          const failure = incompleteSelection(served, fields, 'repository.pullRequests.nodes');
          const entries = served.map((found) => pickFields(selectedPullRequest(found), fields));
          return failure ? { failure } : { value: { entries, total: matching.length } };
        },
        (size) => selectionCost({ pullRequests: { count: size, fields }, lists: 1 })
      );
      if (!listed.ok) return listed;
      return {
        ...listed,
        value: { pullRequests: listed.value.entries, totalCount: listed.value.total },
      };
    },

    async readPullRequestMerge(number, options = {}) {
      const wanted = pullRequestNumber(number);
      return answer('readPullRequestMerge', options, (): Reading<PullRequestMerge> => {
        const pullRequest = simulation.pullRequest(wanted);
        return pullRequest
          ? { value: pullRequestMerge(simulation, pullRequest) }
          : { failure: { kind: 'not-found', status: 404, message: 'Not Found' } };
      });
    },
  };
}
