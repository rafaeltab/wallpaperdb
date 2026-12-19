import { z } from 'zod';
import type { PullObservation } from '@wallpaperdb/factory-capabilities/observe';

const check = z.object({
  __typename: z.string(),
  id: z.string(),
  name: z.string().optional(),
  context: z.string().optional(),
  status: z.string().optional(),
  state: z.string().optional(),
  conclusion: z.string().nullable().optional(),
  detailsUrl: z.string().nullable().optional(),
  targetUrl: z.string().nullable().optional(),
  startedAt: z.string().nullable().optional(),
  completedAt: z.string().nullable().optional(),
});

/** The latest commit of a pull request with its complete check rollup. */
export const headCheckRollup = z.object({
  nodes: z.array(
    z.object({
      commit: z.object({
        oid: z.string(),
        statusCheckRollup: z
          .object({
            state: z.string(),
            contexts: z
              .object({
                nodes: z.array(check),
                pageInfo: z.object({ hasNextPage: z.literal(false) }),
              })
              .optional(),
          })
          .nullable(),
      }),
    })
  ),
});

export const headCommitFields =
  'commits(last:1) { nodes { commit { oid statusCheckRollup { state contexts(first:100) { nodes { __typename ... on CheckRun { id name status conclusion detailsUrl startedAt completedAt } ... on StatusContext { id context state targetUrl } } pageInfo { hasNextPage } } } } } }';

const rollupStates: ReadonlyMap<string, PullObservation['ci']> = new Map([
  ['SUCCESS', 'SUCCESS'],
  ['FAILURE', 'FAILURE'],
  ['ERROR', 'FAILURE'],
  ['PENDING', 'PENDING'],
  ['EXPECTED', 'PENDING'],
]);

type CheckRunState = NonNullable<PullObservation['checkRuns']>[number]['state'];

const checkStates: ReadonlyMap<string, CheckRunState> = new Map([
  ['SUCCESS', 'passed'],
  ['FAILURE', 'failed'],
  ['ERROR', 'failed'],
  ['TIMED_OUT', 'failed'],
  ['CANCELLED', 'failed'],
  ['ACTION_REQUIRED', 'failed'],
  ['STARTUP_FAILURE', 'failed'],
  ['IN_PROGRESS', 'running'],
  ['PENDING', 'running'],
  ['QUEUED', 'queued'],
  ['WAITING', 'queued'],
  ['REQUESTED', 'queued'],
  ['EXPECTED', 'queued'],
  ['SKIPPED', 'skipped'],
  ['NEUTRAL', 'neutral'],
]);

function checkState(value: string | null | undefined): CheckRunState {
  return checkStates.get(value ?? '') ?? 'unknown';
}

interface CheckRollup {
  readonly commit: { readonly oid: string } | null;
  readonly state: string;
  readonly contexts?: readonly z.infer<typeof check>[];
}

export function latestRollup(commits: z.infer<typeof headCheckRollup>): CheckRollup | null {
  const commit = commits.nodes[0]?.commit;
  if (!commit?.statusCheckRollup) return null;
  const { state, contexts } = commit.statusCheckRollup;
  return { commit, state, contexts: contexts?.nodes };
}

/** Check results of the pull request's current head; none when the rollup is for another commit. */
export function headCheckFacts(
  head: string,
  observed: CheckRollup | null
): Pick<PullObservation, 'ci' | 'checkRuns'> {
  const rollup = observed?.commit?.oid === head ? observed : undefined;
  return {
    ci: rollupStates.get(rollup?.state ?? '') ?? 'UNKNOWN',
    checkRuns: rollup?.contexts?.map((check) => ({
      id: check.id,
      name: check.name ?? check.context ?? 'Unknown check',
      state: checkState(check.conclusion ?? check.state ?? check.status),
      url: check.detailsUrl ?? check.targetUrl ?? null,
      head,
      startedAt: check.startedAt ?? null,
      completedAt: check.completedAt ?? null,
    })),
  };
}
