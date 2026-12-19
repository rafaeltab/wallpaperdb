import type { GitHubResult, WorkflowRunList } from '@wallpaperdb/github-sdk';
import type { GitHubTester, NewWorkflowJob } from '../../src/index.js';

export const api = 'https://api.github.com/repos/octocat/demo';
export const web = 'https://github.com/octocat/demo';

export const coreFacts = {
  quota: {
    resource: 'core',
    limit: 5000,
    remaining: 4999,
    used: 1,
    resetAt: '2026-01-01T01:00:00.000Z',
    retryAfterSeconds: null,
    graphqlCost: null,
  },
  scopes: ['repo', 'project'],
};

/** What a test needs to tell the progress of runs apart, newest first. */
export function progress(listed: GitHubResult<WorkflowRunList>) {
  if (!listed.ok) return listed.failure;
  return listed.value.workflowRuns.map(({ id, status, conclusion }) => ({
    id,
    status,
    conclusion,
  }));
}

export const jobsNamed = (...names: string[]): NewWorkflowJob[] => names.map((name) => ({ name }));

export function createRuns(tester: GitHubTester, count: number): void {
  for (let created = 0; created < count; created += 1) tester.createWorkflowRun({ commit: 'main' });
}
