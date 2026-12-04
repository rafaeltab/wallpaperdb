import { Effect } from 'effect';
import type { Unavailable } from '../job/index.js';
import type { CiRepairChecks, ObservedCiFailure, RepairObservation } from './contract.js';
import {
  isCheckApplicable,
  usableChecks,
  type PublishedRebase,
  type PullComparison,
  type RebaseHosting,
  type RebaseSource,
} from '../rebase/index.js';

function matchesPublishedPull(current: PullComparison, comparison: PublishedRebase) {
  return current.sameRepository && current.pr === comparison.pr && current.url === comparison.url;
}

function comparisonRelation(
  live: Pick<PullComparison, 'branch' | 'head' | 'target'>,
  comparison: PublishedRebase,
  checkPassingHead: boolean
) {
  if (live.branch !== comparison.branch || live.target !== comparison.target) return 'changed';
  if (live.head === comparison.head) return 'pinned';
  return checkPassingHead ? 'verify-ancestry' : 'changed';
}

type RawFailure = Pick<ObservedCiFailure, 'head' | 'checks'>;

function observedFailure(
  head: string,
  checks: PullComparison['failingNames']
): RawFailure | undefined {
  return checks?.length ? { head, checks } : undefined;
}

function classifyChecks(
  current: PullComparison,
  head: string,
  pinned: boolean,
  ignored: readonly string[],
  rawFailure: RawFailure | undefined
): RepairObservation {
  const passing = usableChecks(current.checks, [], ignored);
  const failures = (rawFailure?.checks ?? []).filter((name) => isCheckApplicable(name, ignored));
  if (passing)
    return {
      kind: 'passing',
      head,
      checks: current.checks
        .filter(({ name, state }) => state === 'passed' && isCheckApplicable(name, ignored))
        .map(({ name }) => name),
      ignored,
      rawFailure,
    };
  return failures.length
    ? { kind: 'failed', head: current.head, checks: failures, author: current.author, rawFailure }
    : { kind: 'pending', rawFailure, comparisonOpen: pinned ? true : undefined };
}

export function ciRepairChecks(
  hosting: Pick<RebaseHosting, 'observe'>,
  source: Pick<RebaseSource, 'boundary' | 'remoteHead'>,
  ignoredChecks: Effect.Effect<readonly string[], Unavailable>
): CiRepairChecks {
  const inspect = (comparison: PublishedRebase, checkPassingHead: boolean) =>
    Effect.gen(function* () {
      const current = yield* hosting.observe(comparison.pr);
      if (!matchesPublishedPull(current, comparison)) return { kind: 'superseded' } as const;
      if (!current.open) return { kind: 'closed' } as const;
      const { branch, head, target } = current;
      const live = { branch, head, target };
      const relation = comparisonRelation(live, comparison, checkPassingHead);
      const rawFailure = observedFailure(head, current.failingNames);
      if (relation === 'pinned' && !checkPassingHead && !rawFailure)
        return { kind: 'pending', comparisonOpen: true } as const;
      if ((yield* source.remoteHead(branch)) !== head) return { kind: 'pending' } as const;
      const superseded = { kind: 'superseded', live, rawFailure } as const;
      if (relation === 'changed') return superseded;
      if (
        relation === 'verify-ancestry' &&
        (yield* source.boundary(head, [comparison.head])) !== comparison.head
      )
        return superseded;
      const ignored = yield* ignoredChecks;
      return classifyChecks(current, head, relation === 'pinned', ignored, rawFailure);
    }).pipe(
      Effect.tapError((error) => Effect.logError(error)),
      Effect.withSpan('factory.plan.observe-ci-repair')
    );
  return { observe: inspect };
}
