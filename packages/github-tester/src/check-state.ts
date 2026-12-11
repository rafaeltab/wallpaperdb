import type { CheckRun, StatusCheckRollup, StatusContext } from '@wallpaperdb/github-sdk';
import type { BranchState } from './branch-state.js';
import type { CheckCompletion, NewCheck, NewCommitStatus, SimulatedCheck } from './contract.js';
import type { SharedObjects } from './shared-objects.js';

export interface CheckState {
  /**
   * Starts the commit's check run of this name anew and returns its id. `run` makes it the job of
   * a workflow run, which it stays when it is started again.
   */
  start(revision: string, name: string, check: NewCheck, run?: number): string;
  complete(revision: string, name: string, completion: CheckCompletion): void;
  /** Replaces the commit's status of this context and returns its id. */
  setStatus(revision: string, context: string, status: NewCommitStatus): string;
  require(branch: string, name: string): void;
  /** Names of the check runs and status contexts the branch requires. */
  requiredOn(branch: string): ReadonlySet<string>;
  /** `null` while the commit has no check run and no status. */
  rollup(oid: string): StatusCheckRollup | null;
  /** The commit's check run of this name. Throws when the commit has none. */
  checkRun(oid: string, name: string): SimulatedCheckRun;
  /** `null` when no commit has a check run or a status with this id. */
  find(id: string): SimulatedCheck | null;
}

/** A check run of the simulated GitHub, which numbers every one and starts it when it is added. */
export type SimulatedCheckRun = CheckRun & {
  readonly databaseId: number;
  readonly startedAt: string;
};

type Context = SimulatedCheckRun | StatusContext;

/**
 * The conclusions that fail a rollup. GitHub's own grouping of check run conclusions could not be
 * measured, because the capture repository runs no check.
 */
const failing: readonly CheckRun['conclusion'][] = [
  'ACTION_REQUIRED',
  'CANCELLED',
  'FAILURE',
  'STALE',
  'STARTUP_FAILURE',
  'TIMED_OUT',
];

type Outcome = 'failed' | 'pending' | 'passed';

function outcomeOf(context: Context): Outcome {
  if (context.__typename === 'StatusContext') {
    if (context.state === 'ERROR' || context.state === 'FAILURE') return 'failed';
    return context.state === 'SUCCESS' ? 'passed' : 'pending';
  }
  if (context.status !== 'COMPLETED') return 'pending';
  return failing.includes(context.conclusion) ? 'failed' : 'passed';
}

/** A failure outweighs a check that has not finished, which outweighs the ones that passed. */
function rolledUp(contexts: readonly Context[]): StatusCheckRollup['state'] {
  const outcomes = contexts.map(outcomeOf);
  if (outcomes.includes('failed')) return 'FAILURE';
  return outcomes.includes('pending') ? 'PENDING' : 'SUCCESS';
}

export function createCheckState(
  owner: string,
  repository: string,
  now: () => string,
  { branches, shared }: { readonly branches: BranchState; readonly shared: SharedObjects }
): CheckState {
  const path = `/${owner}/${repository}`;
  /** The check runs and statuses of each commit, by kind and name, in the order they were added. */
  const contexts = new Map<string, Map<string, Context>>();
  const required = new Map<string, Set<string>>();
  /** The workflow run each job's check run belongs to, by commit and name. */
  const runs = new Map<string, number>();
  let ids = 0;
  const takeId = () => {
    ids += 1;
    return ids;
  };

  function contextsOf(oid: string): Map<string, Context> {
    const known = contexts.get(oid);
    if (known) return known;
    const added = new Map<string, Context>();
    contexts.set(oid, added);
    return added;
  }

  const checkRunKey = (name: string) => `check run ${name}`;

  function checkRun(oid: string, name: string): SimulatedCheckRun {
    const found = contexts.get(oid)?.get(checkRunKey(name));
    if (found?.__typename === 'CheckRun') return found;
    throw new RangeError(`Commit ${oid} has no check run named ${name}.`);
  }

  return {
    start(revision, name, { status = 'IN_PROGRESS', detailsUrl, externalId = null }, run) {
      const { oid } = branches.at(revision);
      const id = takeId();
      const url = `https://github.com${path}/runs/${id}`;
      const job = `${oid} ${name}`;
      if (run !== undefined) runs.set(job, run);
      const ownedBy = runs.get(job);
      const page =
        ownedBy === undefined ? url : `https://github.com${path}/actions/runs/${ownedBy}/job/${id}`;
      contextsOf(oid).set(checkRunKey(name), {
        __typename: 'CheckRun',
        completedAt: null,
        conclusion: null,
        databaseId: id,
        detailsUrl: detailsUrl === undefined ? page : detailsUrl,
        externalId,
        id: `CR_${id}`,
        name,
        permalink: page,
        resourcePath: `${path}/runs/${id}`,
        startedAt: now(),
        status,
        summary: null,
        text: null,
        title: null,
        url,
      });
      return `CR_${id}`;
    },
    complete(revision, name, { conclusion = 'SUCCESS', title, summary, text }) {
      const { oid } = branches.at(revision);
      const running = checkRun(oid, name);
      contextsOf(oid).set(checkRunKey(name), {
        ...running,
        completedAt: now(),
        conclusion,
        status: 'COMPLETED',
        summary: summary ?? running.summary,
        text: text ?? running.text,
        title: title ?? running.title,
      });
    },
    setStatus(revision, context, { state = 'SUCCESS', description = null, targetUrl = null }) {
      const id = `SC_${takeId()}`;
      contextsOf(branches.at(revision).oid).set(`status ${context}`, {
        __typename: 'StatusContext',
        avatarUrl: shared.actor(owner).avatarUrl,
        context,
        createdAt: now(),
        description,
        id,
        state,
        targetUrl,
        updatedAt: now(),
      });
      return id;
    },
    require(branch, name) {
      required.set(branch, new Set([...(required.get(branch) ?? []), name]));
    },
    requiredOn: (branch) => required.get(branch) ?? new Set(),
    find(id) {
      for (const held of contexts.values()) {
        for (const context of held.values()) {
          if (context.id !== id) continue;
          const name = context.__typename === 'CheckRun' ? context.name : context.context;
          return { __typename: context.__typename, name };
        }
      }
      return null;
    },
    checkRun,
    rollup(oid) {
      const held = [...(contexts.get(oid)?.values() ?? [])];
      if (held.length === 0) return null;
      return {
        commit: branches.commit(oid),
        contexts: structuredClone(held),
        id: `SCR_${oid}`,
        state: rolledUp(held),
      };
    },
  };
}
