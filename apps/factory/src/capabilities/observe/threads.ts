import { Effect, Layer, Semaphore } from 'effect';
import { Time } from '../job/index.js';
import {
  Threads,
  ThreadStore,
  ThreadSource,
  LocalSnapshot,
  ObservationStore,
  observationStaleAfterMs,
  type LocalWork,
  type ObservationState,
  type ThreadFacts,
  type ThreadMetadata,
} from './contract.js';
export const ThreadsLive = Layer.effect(
  Threads,
  Effect.gen(function* () {
    const store = yield* ThreadStore;
    const source = yield* ThreadSource;
    const time = yield* Time;
    const local = yield* LocalSnapshot;
    const github = yield* ObservationStore;
    const lock = yield* Semaphore.make(1);
    let refreshActive = false;
    return {
      snapshot: () =>
        Effect.gen(function* () {
          const value = yield* store.read();
          const now = yield* time.now();
          const ageMs =
            value.observedAt === undefined ? undefined : Math.max(0, now - value.observedAt);
          const stale = ageMs !== undefined && ageMs > observationStaleAfterMs;
          const loading = refreshActive;
          return {
            ...value,
            refreshActive,
            ageMs,
            stale,
            state: loading
              ? ('loading' as const)
              : value.error
                ? ('error' as const)
                : value.observedAt === undefined
                  ? ('initial' as const)
                  : stale
                    ? ('stale' as const)
                    : ('current' as const),
          };
        }),
      refresh: () =>
        Effect.gen(function* () {
          const previous = yield* store.read();
          const startedAt = yield* time.now();
          yield* store.save({ ...previous, startedAt });
          yield* Effect.sync(() => {
            refreshActive = true;
          });
          yield* source.read().pipe(
            Effect.flatMap((facts) =>
              Effect.gen(function* () {
                const { entries } = yield* local.read();
                const retained = yield* github.read();
                const observedAt = yield* time.now();
                yield* store.save({
                  startedAt,
                  observedAt,
                  facts: associate(facts, entries, retained),
                });
              })
            ),
            Effect.catch((error) =>
              Effect.flatMap(time.now(), (failedAt) =>
                store.save({ ...previous, startedAt, failedAt, error: error.operation })
              )
            )
          );
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              refreshActive = false;
            })
          ),
          lock.withPermits(1),
          Effect.withSpan('factory.threads.refresh')
        ),
    } satisfies Threads;
  })
);

type ThreadAssociation = NonNullable<ThreadMetadata['associations']>[number];

function associate(
  facts: ThreadFacts,
  entries: readonly LocalWork[],
  retained: ObservationState
): ThreadFacts {
  return {
    ...facts,
    threads: facts.threads.map((thread) => {
      const bindings = entries.flatMap(({ intent }) => {
        if (!intent) return [];
        const job = retained.jobs?.find((job) => job.kind === 'job' && job.intent.id === intent.id);
        return job?.kind === 'job' &&
          job.execution.kind === 'found' &&
          job.execution.threadId === thread.threadId
          ? [{ intent, execution: job.execution }]
          : [];
      });
      const associations: ThreadAssociation[] = bindings.map((binding) => ({
        issue: binding.intent.issue,
        evidence: 'factory-binding' as const,
        observedAt: retained.jobsObservedAt ?? null,
      }));
      const missingPullRequest = appendClosingReferences(
        associations,
        thread.pullRequests,
        retained
      );
      const associationState = classifyAssociation(
        bindings.length,
        associations,
        missingPullRequest
      );
      const binding = associationState === 'conflicting' ? undefined : bindings[0];
      return {
        ...thread,
        branch: binding?.execution.branch ?? null,
        worktree: binding?.execution.worktree ?? null,
        associations,
        associationState,
      };
    }),
  };
}

function appendClosingReferences(
  associations: ThreadAssociation[],
  pullRequests: ThreadMetadata['pullRequests'],
  retained: ObservationState
): boolean {
  let missingPullRequest = false;
  for (const pr of pullRequests) {
    const observed = retained.facts?.pullRequests.find(
      (value) => value.number === pr.number && value.url === pr.url
    );
    if (!observed) {
      missingPullRequest = true;
      continue;
    }
    for (const issue of observed.linkedIssues ?? [])
      associations.push({
        issue,
        evidence: 'github-closing-reference',
        observedAt: retained.observedAt ?? null,
      });
  }
  return missingPullRequest;
}

function classifyAssociation(
  bindingCount: number,
  associations: readonly ThreadAssociation[],
  missingPullRequest: boolean
) {
  if (
    bindingCount > 1 ||
    (bindingCount === 1 && new Set(associations.map((value) => value.issue)).size > 1)
  )
    return 'conflicting';
  if (associations.length) return 'evidenced';
  return missingPullRequest ? 'unavailable' : 'absent';
}
