import { Effect } from 'effect';
import type { Unavailable } from '../../capabilities/job/index.js';
import type { CiRepair } from '../../capabilities/plan/index.js';
import type {
  PublishedRebase,
  RebaseHosting,
  RebaseSource,
} from '../../capabilities/rebase/index.js';
import { usableChecks } from './checks.js';

export function githubCiRepair(
  hosting: Pick<RebaseHosting, 'observe'>,
  source: Pick<RebaseSource, 'boundary' | 'remoteHead'>,
  ignoredChecks: Effect.Effect<readonly string[], Unavailable>,
  worker: {
    run(
      ...args: [
        ...Parameters<CiRepair['run']>,
        options: { allowLaunch: boolean; trustedHead: boolean },
      ]
    ): ReturnType<CiRepair['run']>;
    release: NonNullable<CiRepair['release']>;
  }
): CiRepair {
  const inspect = (comparison: PublishedRebase, repairing: boolean) =>
    Effect.gen(function* () {
      const current = yield* hosting.observe(comparison.pr);
      if (
        !current.open ||
        !current.sameRepository ||
        current.pr !== comparison.pr ||
        current.url !== comparison.url ||
        current.branch !== comparison.branch ||
        current.target !== comparison.target
      )
        return { kind: 'superseded' } as const;

      const ignored = yield* ignoredChecks;
      const passing = usableChecks(current.checks, [], ignored);
      const failed = current.failingNames?.some((name) => !ignored.includes(name));
      if (!repairing && (!failed || current.head !== comparison.head))
        return { kind: 'pending' } as const;
      if (!passing && !failed && current.head === comparison.head)
        return { kind: 'pending' } as const;
      if ((yield* source.remoteHead(current.branch)) !== current.head)
        return { kind: 'pending' } as const;
      if (
        current.head !== comparison.head &&
        (yield* source.boundary(current.head, [comparison.head])) !== comparison.head
      )
        return { kind: 'superseded' } as const;
      if (passing) return { kind: 'passing', head: current.head } as const;
      return failed
        ? ({ kind: 'failed', head: current.head, author: current.author } as const)
        : ({ kind: 'pending' } as const);
    }).pipe(
      Effect.tapError((error) => Effect.logError(error)),
      Effect.withSpan('factory.github.observe-ci-repair')
    );
  return {
    observe: inspect,
    release: worker.release,
    run: (action, comparison) =>
      Effect.gen(function* () {
        const current = yield* inspect(comparison, true);
        if (current.kind !== 'failed') return 'pending';
        const allowLaunch = current.head === comparison.head;
        // Fetch the pinned worktree base even when a restart lost the local object.
        if (allowLaunch) yield* source.boundary(comparison.head, [comparison.head]);
        return yield* worker.run(action, comparison, {
          allowLaunch,
          trustedHead: current.author === 'rafaeltab' || current.author === 'zero-two-rafaeltab',
        });
      }),
  };
}
