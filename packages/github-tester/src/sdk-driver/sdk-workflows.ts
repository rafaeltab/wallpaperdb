import type {
  GitHub,
  GitHubFailure,
  GitHubResult,
  WorkflowRunListOptions,
} from '@wallpaperdb/github-sdk';
import { pageBounds, workflowRunId } from '../answers/reads.js';
import type { GitHubSimulation, OperationName } from '../contract.js';
import { type Answer, answerPages, type Listed } from './sdk-answers.js';

type WorkflowOperations = Pick<GitHub, 'listWorkflowRuns' | 'readWorkflowRunJobs'>;

const notFound: GitHubFailure = { kind: 'not-found', status: 404, message: 'Not Found' };

export function workflowOperations(
  simulation: GitHubSimulation,
  answer: Answer
): WorkflowOperations {
  /**
   * The SDK asks for the pages of these lists in one size, the limit when that is less than a
   * page, and drops what the last page holds beyond the limit. `held` is the list GitHub holds,
   * or `null` when GitHub does not have it.
   */
  async function list<Entry>(
    operation: OperationName,
    { limit, pageSize, ...options }: WorkflowRunListOptions,
    held: () => readonly Entry[] | null
  ): Promise<GitHubResult<Listed<Entry>>> {
    const bounds = pageBounds(pageSize, limit);
    const size = Math.min(bounds.pageSize, bounds.limit);
    const listed = await answerPages(
      answer,
      operation,
      options,
      { pageSize: size, limit: Math.ceil(bounds.limit / size) * size },
      (start) => {
        const entries = held();
        if (!entries) return { failure: notFound };
        return { value: { entries: entries.slice(start, start + size), total: entries.length } };
      },
      () => undefined
    );
    if (!listed.ok) return listed;
    const { entries, total } = listed.value;
    return { ...listed, value: { entries: entries.slice(0, bounds.limit), total } };
  }

  return {
    async listWorkflowRuns(options = {}) {
      const listed = await list('listWorkflowRuns', options, simulation.workflowRuns);
      if (!listed.ok) return listed;
      const { entries, total } = listed.value;
      return { ...listed, value: { workflowRuns: entries, totalCount: total } };
    },

    async readWorkflowRunJobs(run, options = {}) {
      const wanted = workflowRunId(run);
      const listed = await list('readWorkflowRunJobs', options, () =>
        simulation.workflowRunJobs(wanted)
      );
      if (!listed.ok) return listed;
      const { entries, total } = listed.value;
      return { ...listed, value: { jobs: entries, totalCount: total } };
    },
  };
}
