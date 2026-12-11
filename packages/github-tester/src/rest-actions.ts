import type { WorkflowRun } from '@wallpaperdb/github-sdk';
import type { GitHubSimulation } from './contract.js';
import type { RestAnswer, RestRequest } from './rest-api.js';
import { notFoundAt, pageOf } from './rest-pages.js';

/** GitHub addresses a repository by name, and by number in the pages it announces. */
const runsPath =
  /^\/(?:repos\/([^/]+)\/([^/]+)|repositories\/(\d+))\/actions\/runs(?:\/(\d+)\/(jobs))?$/;

const runsNotFound = notFoundAt(
  'https://docs.github.com/rest/actions/workflow-runs#list-workflow-runs-for-a-repository'
);
const jobsNotFound = notFoundAt(
  'https://docs.github.com/rest/actions/workflow-jobs#list-jobs-for-a-workflow-run'
);

/**
 * Serves the workflow runs of the repository and the latest jobs of a run. `repository` is the
 * repository object GitHub repeats in every run.
 */
export function createActionsApi(
  simulation: GitHubSimulation,
  repository: () => unknown
): (method: string, url: URL) => RestRequest | null {
  function runAnswer(run: WorkflowRun) {
    return {
      ...run,
      head_repository: repository(),
      pull_requests: [],
      referenced_workflows: [],
      repository: repository(),
    };
  }

  /** One page of the list GitHub serves at `path` of the repository, under the name `field`. */
  function listed(
    url: URL,
    path: string,
    field: string,
    entries: readonly unknown[],
    query = ''
  ): RestAnswer {
    const list = `${url.origin}/repositories/${simulation.repository().databaseId}${path}`;
    const { slice, link } = pageOf(url, list, entries.length, query);
    return {
      headers: link === undefined ? {} : { link },
      body: { total_count: entries.length, [field]: slice(entries) },
    };
  }

  function runs(url: URL): RestAnswer {
    const answers = simulation.workflowRuns().map(runAnswer);
    return listed(url, '/actions/runs', 'workflow_runs', answers);
  }

  function jobs(run: number, url: URL): RestAnswer {
    const found = simulation.workflowRunJobs(run);
    if (!found) return jobsNotFound;
    const filter = url.searchParams.has('filter') ? '&filter=latest' : '';
    return listed(url, `/actions/runs/${run}/jobs`, 'jobs', found, filter);
  }

  return (method, url) => {
    const [whole, owner, name, id, run, list] = runsPath.exec(url.pathname) ?? [];
    if (method !== 'GET' || whole === undefined) return null;
    const known = () =>
      id === undefined
        ? `${owner}/${name}`.toLowerCase() === simulation.repository().nameWithOwner.toLowerCase()
        : Number(id) === simulation.repository().databaseId;
    if (list === undefined) {
      return { operation: 'listWorkflowRuns', answer: () => (known() ? runs(url) : runsNotFound) };
    }
    const filter = url.searchParams.get('filter') ?? 'latest';
    if (filter !== 'latest') {
      throw simulation.unsupported(`the jobs of a workflow run filtered by ${filter}`);
    }
    return {
      operation: 'readWorkflowRunJobs',
      answer: () => (known() ? jobs(Number(run), url) : jobsNotFound),
    };
  };
}
