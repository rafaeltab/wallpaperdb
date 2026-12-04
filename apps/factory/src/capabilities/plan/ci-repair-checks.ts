import { Effect } from 'effect';
import type { Unavailable } from '../job/index.js';
import type { CiRepairChecks } from './contract.js';
import {
  isCheckApplicable,
  usableChecks,
  type PublishedRebase,
  type RebaseHosting,
  type RebaseSource,
} from '../rebase/index.js';

export function ciRepairChecks(
  hosting: Pick<RebaseHosting, 'observe'>,
  source: Pick<RebaseSource, 'boundary' | 'remoteHead'>,
  ignoredChecks: Effect.Effect<readonly string[], Unavailable>
): CiRepairChecks {
  const inspect = (comparison: PublishedRebase, checkPassingHead: boolean) =>
    Effect.gen(function* () {
      const current = yield* hosting.observe(comparison.pr);
      if (!current.sameRepository || current.pr !== comparison.pr || current.url !== comparison.url)
        return { kind: 'superseded' } as const;
      if (!current.open) return { kind: 'closed' } as const;
      const { branch, head, target } = current;
      const changedTarget = branch !== comparison.branch || target !== comparison.target;
      const observedFailures = current.failingNames ?? [];
      const rawFailure = observedFailures.length ? { head, checks: observedFailures } : undefined;
      const superseded = {
        kind: 'superseded',
        live: { branch, head, target },
        rawFailure,
      } as const;
      if (
        !changedTarget &&
        !checkPassingHead &&
        head === comparison.head &&
        !current.failingNames?.length
      )
        return { kind: 'pending', comparisonOpen: true } as const;
      if ((yield* source.remoteHead(branch)) !== head) return { kind: 'pending' } as const;
      if (changedTarget || (!checkPassingHead && head !== comparison.head)) return superseded;
      if (
        head !== comparison.head &&
        (yield* source.boundary(head, [comparison.head])) !== comparison.head
      )
        return superseded;
      const ignored = yield* ignoredChecks;
      const passing = usableChecks(current.checks, [], ignored);
      const failures = observedFailures.filter((name) => isCheckApplicable(name, ignored));
      if (passing)
        return {
          kind: 'passing',
          head,
          checks: current.checks
            .filter(({ name, state }) => state === 'passed' && isCheckApplicable(name, ignored))
            .map(({ name }) => name),
          ignored,
          rawFailure,
        } as const;
      return failures.length
        ? ({
            kind: 'failed',
            head: current.head,
            checks: failures,
            author: current.author,
            rawFailure,
          } as const)
        : ({
            kind: 'pending',
            rawFailure,
            comparisonOpen: head === comparison.head ? true : undefined,
          } as const);
    }).pipe(
      Effect.tapError((error) => Effect.logError(error)),
      Effect.withSpan('factory.plan.observe-ci-repair')
    );
  return { observe: inspect };
}
