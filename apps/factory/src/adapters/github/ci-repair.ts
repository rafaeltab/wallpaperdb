import { Effect } from 'effect';
import type { Unavailable } from '../../capabilities/job/index.js';
import type { CiRepairChecks } from '../../capabilities/plan/index.js';
import type {
  PublishedRebase,
  RebaseHosting,
  RebaseSource,
} from '../../capabilities/rebase/index.js';
import { usableChecks } from './checks.js';

export function githubCiRepairChecks(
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
      if (current.branch !== comparison.branch || current.target !== comparison.target)
        return { kind: 'superseded' } as const;

      if (!checkPassingHead && (!current.failingNames?.length || current.head !== comparison.head))
        return { kind: 'pending' } as const;
      if ((yield* source.remoteHead(current.branch)) !== current.head)
        return { kind: 'pending' } as const;
      if (
        current.head !== comparison.head &&
        (yield* source.boundary(current.head, [comparison.head])) !== comparison.head
      )
        return { kind: 'superseded' } as const;
      const ignored = yield* ignoredChecks;
      const passing = usableChecks(current.checks, [], ignored);
      const failures = (current.failingNames ?? []).filter((name) => !ignored.includes(name));
      if (passing) return { kind: 'passing', head: current.head } as const;
      return failures.length
        ? ({
            kind: 'failed',
            head: current.head,
            checks: failures,
            author: current.author,
          } as const)
        : ({ kind: 'pending' } as const);
    }).pipe(
      Effect.tapError((error) => Effect.logError(error)),
      Effect.withSpan('factory.github.observe-ci-repair')
    );
  return { observe: inspect };
}
