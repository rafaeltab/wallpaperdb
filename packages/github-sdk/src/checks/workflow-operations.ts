import type { GitHub, GitHubConfig, GitHubResult, WorkflowRunListOptions } from '../contract.js';
import { workflowRunId } from '../objects/numbers.js';
import { pageBounds, readPages } from '../transport/pagination.js';
import type { Decoder, Requests } from '../transport/requests.js';
import { workflowJobPage, workflowRunPage } from './workflow-runs.js';

type WorkflowOperations = Pick<GitHub, 'listWorkflowRuns' | 'readWorkflowRunJobs'>;

interface Listed<Entry> {
  readonly entries: readonly Entry[];
  readonly last: { readonly totalCount: number };
}

/**
 * GitHub pages these lists by position, so a list that ends short of the count it reports is
 * incomplete, never a shorter list.
 */
function counted<Entry>(
  read: GitHubResult<Listed<Entry>>,
  limit = Number.POSITIVE_INFINITY
): GitHubResult<{ readonly entries: readonly Entry[]; readonly totalCount: number }> {
  if (!read.ok) return read;
  const { quota, scopes } = read;
  const { entries, last } = read.value;
  if (entries.length >= Math.min(limit, last.totalCount)) {
    return { ok: true, value: { entries, totalCount: last.totalCount }, quota, scopes };
  }
  const message = `GitHub holds ${last.totalCount} entries and returned ${entries.length}`;
  return { ok: false, failure: { kind: 'incomplete-read', message }, quota, scopes };
}

export function workflowOperations(requests: Requests, config: GitHubConfig): WorkflowOperations {
  const runsPath = `repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repository)}/actions/runs`;

  /**
   * GitHub numbers the pages of these lists by their size, so every request of a read asks for
   * pages of one size: the limit, when that is less than a page.
   */
  async function list<Entry>(
    path: string,
    schema: Decoder<{ readonly entries: readonly Entry[]; readonly totalCount: number }>,
    { limit, pageSize, ...options }: WorkflowRunListOptions
  ) {
    const bounds = pageBounds(pageSize, limit);
    const size = Math.min(bounds.pageSize, bounds.limit);
    const read = await readPages(1, bounds, options, (page, _size, call) =>
      requests.restPage(path, { number: page, size }, schema, call)
    );
    return counted(read, limit);
  }

  return {
    async listWorkflowRuns(options = {}) {
      const listed = await list(runsPath, workflowRunPage, options);
      if (!listed.ok) return listed;
      const { entries, totalCount } = listed.value;
      return { ...listed, value: { workflowRuns: entries, totalCount } };
    },

    async readWorkflowRunJobs(run, options = {}) {
      const path = `${runsPath}/${workflowRunId(run)}/jobs?filter=latest`;
      const listed = await list(path, workflowJobPage, options);
      if (!listed.ok) return listed;
      const { entries, totalCount } = listed.value;
      return { ...listed, value: { jobs: entries, totalCount } };
    },
  };
}
