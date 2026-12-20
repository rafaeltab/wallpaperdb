import type { GitHub } from '@wallpaperdb/github-sdk';
import { pageBounds, pullRequestNumber, stackNumber } from '../answers/reads.js';
import type { GitHubSimulation } from '../contract.js';
import { restStack, restStackDetails } from '../http-driver/rest/rest-stacks.js';
import { type Answer, answerPages, written } from './sdk-answers.js';

type StackOperations = Pick<
  GitHub,
  'readPullRequestStacks' | 'createStack' | 'addPullRequestsToStack'
>;

export function stackOperations(simulation: GitHubSimulation, answer: Answer): StackOperations {
  const numbered = (pullRequests: readonly number[]) => pullRequests.map(pullRequestNumber);
  return {
    async readPullRequestStacks(pullRequest, { pageSize, ...options } = {}) {
      const wanted = pullRequestNumber(pullRequest);
      const listed = await answerPages(
        answer,
        'readPullRequestStacks',
        options,
        pageBounds(pageSize),
        (start, size) => {
          const stacks = simulation.stacksOf(wanted);
          const entries = stacks
            .slice(start, start + size)
            .map((stack) => restStack(simulation, stack));
          return { value: { entries, total: stacks.length } };
        },
        () => undefined
      );
      return listed.ok ? { ...listed, value: listed.value.entries } : listed;
    },

    async createStack(pullRequests, options = {}) {
      const wanted = numbered(pullRequests);
      return answer('createStack', options, () =>
        written(simulation.createStack(wanted), (stack) => restStackDetails(simulation, stack))
      );
    },

    async addPullRequestsToStack(stack, pullRequests, options = {}) {
      const [extended, wanted] = [stackNumber(stack), numbered(pullRequests)];
      return answer('addPullRequestsToStack', options, () =>
        written(simulation.addPullRequestsToStack(extended, wanted), (changed) =>
          restStackDetails(simulation, changed)
        )
      );
    },
  };
}
