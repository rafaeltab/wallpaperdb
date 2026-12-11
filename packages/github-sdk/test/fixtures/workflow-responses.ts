import type { WorkflowJob, WorkflowRun } from '../../src/index.js';
import { hubotRest } from './blocked-by-response.js';

const api = 'https://api.github.com/repos/octo-org/demo';
const web = 'https://github.com/octo-org/demo';
const head = '1111111111111111111111111111111111111111';

/** What the SDK reports for `workflowRunAnswer(workflowRun(id))`: a finished run of `octo-org/demo`. */
export function workflowRun(id: number): WorkflowRun {
  const url = `${api}/actions/runs/${id}`;
  return {
    actor: hubotRest,
    artifacts_url: `${url}/artifacts`,
    cancel_url: `${url}/cancel`,
    check_suite_id: 132151160081,
    check_suite_node_id: 'CS_kwDOA1',
    check_suite_url: `${api}/check-suites/132151160081`,
    conclusion: 'success',
    created_at: '2026-01-03T00:00:00Z',
    display_title: 'Use the SDK for issue reads',
    event: 'pull_request',
    head_branch: 'use-the-sdk',
    head_commit: {
      author: { email: 'hubot@users.noreply.github.com', name: 'Hubot' },
      committer: { email: 'noreply@github.com', name: 'GitHub' },
      id: head,
      message: 'Use the SDK for issue reads',
      timestamp: '2026-01-02T23:59:00Z',
      tree_id: '5555555555555555555555555555555555555555',
    },
    head_sha: head,
    html_url: `${web}/actions/runs/${id}`,
    id,
    jobs_url: `${url}/jobs`,
    logs_url: `${url}/logs`,
    name: 'CI',
    node_id: 'WFR_kwLOA1',
    path: '.github/workflows/ci.yml',
    previous_attempt_url: null,
    rerun_url: `${url}/rerun`,
    run_attempt: 1,
    run_number: 2307,
    run_started_at: '2026-01-03T00:00:00Z',
    status: 'completed',
    triggering_actor: hubotRest,
    updated_at: '2026-01-03T00:06:30Z',
    url,
    workflow_id: 209489233,
    workflow_url: `${api}/actions/workflows/209489233`,
  };
}

/** A run GitHub has queued for a commit it no longer shows, started by an account that is gone. */
export function queuedWorkflowRun(id: number): WorkflowRun {
  return {
    ...workflowRun(id),
    actor: null,
    conclusion: null,
    head_branch: null,
    head_commit: null,
    name: null,
    status: 'queued',
    triggering_actor: null,
  };
}

const minimalRepository = {
  id: 1492350441,
  node_id: 'R_kgDOA1',
  name: 'demo',
  full_name: 'octo-org/demo',
  private: true,
  owner: hubotRest,
  html_url: web,
  description: null,
  fork: false,
  url: api,
};

/** The run as GitHub answers it, with the objects the SDK does not report. */
export function workflowRunAnswer(run: WorkflowRun) {
  return {
    ...run,
    pull_requests: [
      {
        url: `${api}/pulls/45`,
        id: 5779169908,
        number: 45,
        head: { ref: 'use-the-sdk', sha: head, repo: { id: 1492350441, url: api, name: 'demo' } },
        base: { ref: 'main', sha: head, repo: { id: 1492350441, url: api, name: 'demo' } },
      },
    ],
    referenced_workflows: [],
    repository: minimalRepository,
    head_repository: minimalRepository,
  };
}

export function workflowRunsAnswer(runs: readonly WorkflowRun[], total = runs.length) {
  return { total_count: total, workflow_runs: runs.map(workflowRunAnswer) };
}

/** A finished job of run 48883068884 with two steps. */
export function workflowJob(id: number): WorkflowJob {
  return {
    check_run_url: `${api}/check-runs/${id}`,
    completed_at: '2026-01-03T00:06:27Z',
    conclusion: 'success',
    created_at: '2026-01-03T00:00:00Z',
    head_branch: 'use-the-sdk',
    head_sha: head,
    html_url: `${web}/actions/runs/48883068884/job/${id}`,
    id,
    labels: ['ubuntu-24.04'],
    name: 'Build, Lint, and Test',
    node_id: 'CR_kwDOA1',
    run_attempt: 1,
    run_id: 48883068884,
    run_url: `${api}/actions/runs/48883068884`,
    runner_group_id: 0,
    runner_group_name: 'GitHub Actions',
    runner_id: 1000011080,
    runner_name: 'GitHub Actions 1000011080',
    started_at: '2026-01-03T00:00:01Z',
    status: 'completed',
    steps: [
      {
        completed_at: '2026-01-03T00:00:04Z',
        conclusion: 'success',
        name: 'Set up job',
        number: 1,
        started_at: '2026-01-03T00:00:01Z',
        status: 'completed',
      },
      {
        completed_at: '2026-01-03T00:06:27Z',
        conclusion: 'success',
        name: 'Run make ci',
        number: 2,
        started_at: '2026-01-03T00:00:04Z',
        status: 'completed',
      },
    ],
    url: `${api}/actions/jobs/${id}`,
    workflow_name: 'CI',
  };
}

/** A job that waits for a runner, with a step that has not started. */
export function queuedWorkflowJob(id: number): WorkflowJob {
  return {
    ...workflowJob(id),
    completed_at: null,
    conclusion: null,
    head_branch: null,
    html_url: null,
    runner_group_id: null,
    runner_group_name: null,
    runner_id: null,
    runner_name: null,
    status: 'queued',
    steps: [
      {
        completed_at: null,
        conclusion: null,
        name: 'Set up job',
        number: 1,
        started_at: null,
        status: 'queued',
      },
    ],
    workflow_name: null,
  };
}

export function workflowJobsAnswer(jobs: readonly WorkflowJob[], total = jobs.length) {
  return { total_count: total, jobs };
}
