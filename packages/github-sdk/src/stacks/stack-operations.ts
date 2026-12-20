import type { GitHub, GitHubConfig } from '../contract.js';
import { pullRequestNumber, stackNumber } from '../objects/numbers.js';
import { pageBounds, readPages } from '../transport/pagination.js';
import type { Requests } from '../transport/requests.js';
import { stackDetails, stackPage } from './stack.js';

type StackOperations = Pick<
  GitHub,
  'readPullRequestStacks' | 'createStack' | 'addPullRequestsToStack'
>;

export function stackOperations(requests: Requests, config: GitHubConfig): StackOperations {
  const stacksPath = `repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repository)}/stacks`;
  const numbered = (pullRequests: readonly number[]) =>
    pullRequests.map((number) => pullRequestNumber(number));
  return {
    async readPullRequestStacks(pullRequest, { pageSize, ...options } = {}) {
      const path = `${stacksPath}?pull_request=${pullRequestNumber(pullRequest)}`;
      const read = await readPages(1, pageBounds(pageSize), options, (page, size, call) =>
        requests.restPage(path, { number: page, size }, stackPage, call)
      );
      return read.ok ? { ...read, value: read.value.entries } : read;
    },

    async createStack(pullRequests, options = {}) {
      return requests.rest(
        { method: 'POST', path: stacksPath, body: { pull_requests: numbered(pullRequests) } },
        stackDetails,
        options
      );
    },

    async addPullRequestsToStack(stack, pullRequests, options = {}) {
      return requests.rest(
        {
          method: 'POST',
          path: `${stacksPath}/${stackNumber(stack)}/add`,
          body: { pull_requests: numbered(pullRequests) },
        },
        stackDetails,
        options
      );
    },
  };
}
