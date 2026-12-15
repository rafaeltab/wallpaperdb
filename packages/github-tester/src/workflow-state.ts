import type { WorkflowJob, WorkflowRun, WorkflowStep } from '@wallpaperdb/github-sdk';
import type { BranchState } from './branch-state.js';
import type { CheckState } from './check-state.js';
import type { CommitViews } from './commit-views.js';
import type { NewWorkflowRun, NewWorkflowStep } from './contract.js';
import { restRoot } from './rest-issues.js';

export interface WorkflowState {
  create(run: NewWorkflowRun): number;
  updateStep(run: number, job: string, step: NewWorkflowStep): void;
  list(): readonly WorkflowRun[];
  /** `null` when the repository has no such run. */
  jobs(run: number): readonly WorkflowJob[] | null;
}

interface StoredJob {
  readonly name: string;
  steps: readonly WorkflowStep[];
}

interface StoredRun {
  readonly id: number;
  /** Position among the runs of its workflow. */
  readonly number: number;
  readonly name: string;
  readonly event: string;
  readonly branch: string | null;
  readonly oid: string;
  readonly createdAt: string;
  readonly jobs: readonly StoredJob[];
}

/** The conclusions of a job that leave its run a success. */
const passing: readonly WorkflowJob['conclusion'][] = ['success', 'neutral', 'skipped'];

function progressOf(jobs: readonly WorkflowJob[]): Pick<WorkflowRun, 'status' | 'conclusion'> {
  if (jobs.length === 0 || jobs.some(({ status }) => status !== 'completed')) {
    const started = jobs.some(({ status }) => status === 'in_progress' || status === 'completed');
    return { status: started ? 'in_progress' : 'queued', conclusion: null };
  }
  const troubles = jobs.map(({ conclusion }) => conclusion).filter((c) => !passing.includes(c));
  if (troubles.length === 0) return { status: 'completed', conclusion: 'success' };
  const cancelled = troubles.every((conclusion) => conclusion === 'cancelled');
  return { status: 'completed', conclusion: cancelled ? 'cancelled' : 'failure' };
}

function stepAt(
  { name, status = 'completed', conclusion }: NewWorkflowStep,
  index: number,
  at: string
): WorkflowStep {
  const concluded = status === 'completed' ? 'success' : null;
  return {
    completed_at: status === 'completed' ? at : null,
    conclusion: conclusion === undefined ? concluded : conclusion,
    name,
    number: index + 1,
    started_at: status === 'queued' ? null : at,
    status,
  };
}

const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-');

export function createWorkflowState(
  owner: string,
  repository: string,
  now: () => string,
  {
    branches,
    commits,
    checks,
  }: { readonly branches: BranchState; readonly commits: CommitViews; readonly checks: CheckState }
): WorkflowState {
  const web = `https://github.com/${owner}/${repository}`;
  const rest = `${restRoot}/repos/${owner}/${repository}`;
  const runs: StoredRun[] = [];
  /** The workflows that ran, in the order each first did. */
  const workflows: string[] = [];

  function job(run: StoredRun, { name, steps }: StoredJob): WorkflowJob {
    const check = checks.checkRun(run.oid, name);
    const id = check.databaseId;
    const onRunner = check.status === 'IN_PROGRESS' || check.status === 'COMPLETED';
    return {
      check_run_url: `${rest}/check-runs/${id}`,
      completed_at: check.completedAt,
      conclusion: check.conclusion?.toLowerCase() ?? null,
      created_at: run.createdAt,
      head_branch: run.branch,
      head_sha: run.oid,
      html_url: `${web}/actions/runs/${run.id}/job/${id}`,
      id,
      labels: ['ubuntu-latest'],
      name,
      node_id: check.id,
      run_attempt: 1,
      run_id: run.id,
      run_url: `${rest}/actions/runs/${run.id}`,
      runner_group_id: onRunner ? 0 : null,
      runner_group_name: onRunner ? 'GitHub Actions' : null,
      runner_id: onRunner ? id : null,
      runner_name: onRunner ? `GitHub Actions ${id}` : null,
      started_at: check.startedAt,
      status: check.status.toLowerCase(),
      steps: structuredClone([...steps]),
      url: `${rest}/actions/jobs/${id}`,
      workflow_name: run.name,
    };
  }

  const jobsOf = (run: StoredRun) => run.jobs.map((stored) => job(run, stored));

  function view(run: StoredRun): WorkflowRun {
    const jobs = jobsOf(run);
    const url = `${rest}/actions/runs/${run.id}`;
    const workflow = workflows.indexOf(run.name) + 1;
    const { actor, commit } = commits.headCommit(run.oid);
    const finished = jobs.flatMap(({ completed_at }) => completed_at ?? []).sort();
    const { status, conclusion } = progressOf(jobs);
    return {
      actor,
      artifacts_url: `${url}/artifacts`,
      cancel_url: `${url}/cancel`,
      check_suite_id: run.id,
      check_suite_node_id: `CS_${run.id}`,
      check_suite_url: `${rest}/check-suites/${run.id}`,
      conclusion,
      created_at: run.createdAt,
      display_title: commit.message.split('\n')[0],
      event: run.event,
      head_branch: run.branch,
      head_commit: commit,
      head_sha: run.oid,
      html_url: `${web}/actions/runs/${run.id}`,
      id: run.id,
      jobs_url: `${url}/jobs`,
      logs_url: `${url}/logs`,
      name: run.name,
      node_id: `WFR_${run.id}`,
      path: `.github/workflows/${slug(run.name)}.yml`,
      previous_attempt_url: null,
      rerun_url: `${url}/rerun`,
      run_attempt: 1,
      run_number: run.number,
      run_started_at: run.createdAt,
      status,
      triggering_actor: actor,
      updated_at: finished.at(-1) ?? run.createdAt,
      url,
      workflow_id: workflow,
      workflow_url: `${rest}/actions/workflows/${workflow}`,
    };
  }

  return {
    create({ commit, name = 'CI', event = 'push', jobs = [] }) {
      const { oid } = branches.at(commit);
      const id = runs.length + 1;
      if (!workflows.includes(name)) workflows.push(name);
      runs.push({
        id,
        number: runs.filter((run) => run.name === name).length + 1,
        name,
        event,
        branch: branches.tip(commit) === null ? null : commit,
        oid,
        createdAt: now(),
        jobs: jobs.map((described) => ({
          name: described.name,
          steps: (described.steps ?? []).map((step, index) => stepAt(step, index, now())),
        })),
      });
      for (const { name: job, status } of jobs) checks.start(oid, job, { status }, id);
      return id;
    },
    updateStep(id, jobName, changed) {
      const stored = runs
        .find((run) => run.id === id)
        ?.jobs.find((candidate) => candidate.name === jobName);
      const step = stored?.steps.find(({ name }) => name === changed.name);
      if (!stored || !step) {
        throw new RangeError(
          `The job ${jobName} of workflow run ${id} has no step ${changed.name}.`
        );
      }
      const moved = stepAt(changed, step.number - 1, now());
      const started_at = moved.started_at && (step.started_at ?? moved.started_at);
      stored.steps = stored.steps.map((kept) => (kept === step ? { ...moved, started_at } : kept));
    },
    list: () => runs.map(view).reverse(),
    jobs(id) {
      const run = runs.find((candidate) => candidate.id === id);
      return run ? jobsOf(run) : null;
    },
  };
}
