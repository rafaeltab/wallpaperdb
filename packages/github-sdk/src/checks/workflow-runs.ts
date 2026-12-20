import { z } from 'zod';
import { restUser } from '../objects/rest-objects.js';
import { count } from '../objects/scalars.js';

const gitIdentity = z.object({ email: z.string(), name: z.string() });

const workflowRun = z.object({
  actor: restUser.nullable(),
  artifacts_url: z.string(),
  cancel_url: z.string(),
  check_suite_id: count,
  check_suite_node_id: z.string(),
  check_suite_url: z.string(),
  conclusion: z.string().nullable(),
  created_at: z.string(),
  display_title: z.string(),
  event: z.string(),
  head_branch: z.string().nullable(),
  head_commit: z
    .object({
      author: gitIdentity.nullable(),
      committer: gitIdentity.nullable(),
      id: z.string(),
      message: z.string(),
      timestamp: z.string(),
      tree_id: z.string(),
    })
    .nullable(),
  head_sha: z.string(),
  html_url: z.string(),
  id: count,
  jobs_url: z.string(),
  logs_url: z.string(),
  name: z.string().nullable(),
  node_id: z.string(),
  path: z.string(),
  previous_attempt_url: z.string().nullable(),
  rerun_url: z.string(),
  run_attempt: count,
  run_number: count,
  run_started_at: z.string(),
  status: z.string().nullable(),
  triggering_actor: restUser.nullable(),
  updated_at: z.string(),
  url: z.string(),
  workflow_id: count,
  workflow_url: z.string(),
});

const workflowStep = z.object({
  completed_at: z.string().nullable(),
  conclusion: z.string().nullable(),
  name: z.string(),
  number: count,
  started_at: z.string().nullable(),
  status: z.string(),
});

const workflowJob = z.object({
  check_run_url: z.string(),
  completed_at: z.string().nullable(),
  conclusion: z.string().nullable(),
  created_at: z.string(),
  head_branch: z.string().nullable(),
  head_sha: z.string(),
  html_url: z.string().nullable(),
  id: count,
  labels: z.array(z.string()),
  name: z.string(),
  node_id: z.string(),
  run_attempt: count,
  run_id: count,
  run_url: z.string(),
  runner_group_id: count.nullable(),
  runner_group_name: z.string().nullable(),
  runner_id: count.nullable(),
  runner_name: z.string().nullable(),
  started_at: z.string(),
  status: z.string(),
  steps: z.array(workflowStep),
  url: z.string(),
  workflow_name: z.string().nullable(),
});

export const workflowRunPage = z
  .object({ total_count: count, workflow_runs: z.array(workflowRun) })
  .transform(({ total_count, workflow_runs }) => ({
    entries: workflow_runs,
    totalCount: total_count,
  }));

export const workflowJobPage = z
  .object({ total_count: count, jobs: z.array(workflowJob) })
  .transform(({ total_count, jobs }) => ({ entries: jobs, totalCount: total_count }));

/**
 * Field names and values follow the workflow run object of GitHub's REST API: its scalar fields,
 * the two actors and the head commit. `status` and `conclusion` are GitHub's words, such as
 * `completed` and `success`.
 */
export type WorkflowRun = z.infer<typeof workflowRun>;
/** Field names and values follow the job object of GitHub's REST API, with the job's steps. */
export type WorkflowJob = z.infer<typeof workflowJob>;
export type WorkflowStep = z.infer<typeof workflowStep>;
