import { Deferred, Effect, type Scope } from 'effect';
import { type Issues, Unavailable } from '@wallpaperdb/factory-capabilities/job';
import type { SelectedPullRequest } from '@wallpaperdb/github-sdk';
import { contentOf, readSelection } from './content-reads.js';
import { settledPromise } from './settled-promise.js';
import { landingEvidence } from './landing.js';
import { GitHubAdapterError } from './errors.js';
import type { SdkSend } from './sdk-requests.js';
import { readStackMembership, writeStack } from './stacks.js';

/** How registration reaches GitHub. The stack itself is still written through `gh`. */
export interface StackRegistrationAccess {
  readonly send: SdkSend;
  readonly write: Parameters<typeof writeStack>[0];
}
type StackMembership = Awaited<ReturnType<typeof readStackMembership>>;
type Register = NonNullable<Issues['registerStack']>;
type Publication = Parameters<Register>[0];
type RegistrationResult = Exclude<Effect.Success<ReturnType<Register>>, 'scheduled'>;
type Registration =
  | { kind: 'registered' | 'standalone' | 'unregistered' }
  | { kind: 'write'; members: readonly number[]; stack?: number };

const pullFields = [
  'baseRefName',
  'headRefName',
  'headRefOid',
  'isCrossRepository',
  'state',
  'url',
] as const;
type PublishedPull = Pick<SelectedPullRequest, (typeof pullFields)[number]>;

export function stackRegistration({
  send,
  write,
}: StackRegistrationAccess): (
  publication: Publication
) => Effect.Effect<RegistrationResult, Unavailable> {
  return (publication) => {
    const fields = { parent: publication.parent.pr, topic: publication.topic.pr };
    return settledPromise({
      try: async (signal) => {
        let current = await observe(send, publication, signal);
        let failure: unknown;
        // A failed request may have committed the write or overlapped another writer.
        // Try once more only when a fresh comparison calls for a write.
        for (let attempt = 0; attempt < 2 && current.kind === 'write'; attempt++) {
          try {
            await writeStack(write, current.members, signal, current.stack);
          } catch (cause) {
            signal.throwIfAborted();
            failure = cause;
          }
          current = await observe(send, publication, signal);
        }
        if (current.kind === 'write')
          throw new GitHubAdapterError({
            message: 'GitHub did not confirm stack registration',
            cause: failure,
          });
        return { result: current.kind, cause: failure };
      },
      catch: (cause) => new Unavailable({ operation: 'register-native-stack', cause }),
    }).pipe(
      Effect.tap(({ result, cause }) =>
        result === 'unregistered'
          ? Effect.logWarning('Native stack registration could not confirm the PR order', {
              ...fields,
              cause,
            })
          : Effect.void
      ),
      Effect.tapError((error) =>
        Effect.logWarning('Native stack registration failed', { ...fields, error })
      ),
      Effect.map(({ result }) => result),
      Effect.withSpan('factory.github.register-native-stack')
    );
  };
}

export function scheduledStackRegistrations(access: StackRegistrationAccess, scope: Scope.Scope) {
  const register = stackRegistration(access);
  const pending = new Map<number, Deferred.Deferred<void>>();
  const schedule: Register = (publication) =>
    Effect.gen(function* () {
      const { parent, topic } = publication;
      // An extension observes membership after its parent's pending attempt settles.
      const previous = [pending.get(parent.pr), pending.get(topic.pr)];
      const done = yield* Deferred.make<void>();
      pending.set(topic.pr, done);
      yield* Effect.forkIn(
        Effect.gen(function* () {
          for (const attempt of previous) {
            if (attempt) yield* Deferred.await(attempt);
          }
          yield* register(publication).pipe(Effect.ignore);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (pending.get(topic.pr) === done) pending.delete(topic.pr);
            }).pipe(Effect.andThen(Deferred.succeed(done, undefined)))
          )
        ),
        scope,
        { uninterruptible: false }
      );
      return 'scheduled' as const;
    }).pipe(Effect.uninterruptible);
  return {
    schedule,
    drain: Effect.suspend(() =>
      Effect.forEach([...pending.values()], Deferred.await, { discard: true })
    ),
  };
}

async function observe(
  send: SdkSend,
  { parent, topic }: Publication,
  signal: AbortSignal
): Promise<Registration> {
  const parentGroups = await readStackMembership(send, parent.pr, signal);
  const topicGroups = await readStackMembership(send, topic.pr, signal);
  const { pullRequests } = await readSelection(
    send,
    { pullRequests: { numbers: [parent.pr, topic.pr], fields: pullFields } },
    signal
  );
  const lower = contentOf(pullRequests, parent.pr);
  const upper = contentOf(pullRequests, topic.pr);
  if (
    !matchesPublishedPull(lower, parent) ||
    !matchesPublishedPull(upper, topic) ||
    upper.state !== 'OPEN'
  )
    return { kind: 'unregistered' };
  if (lower.state === 'MERGED' && upper.baseRefName === 'main') {
    const landed = await landingEvidence(send, lower, signal);
    if (landed?.branch === 'main') return { kind: 'standalone' };
  }
  if (lower.state !== 'OPEN' || upper.baseRefName !== parent.branch)
    return { kind: 'unregistered' };
  return planStackRegistration({ parent, topic }, upper.headRefOid, parentGroups, topicGroups);
}

function matchesPublishedPull(pull: PublishedPull, expected: Publication['parent']) {
  return !pull.isCrossRepository && pull.headRefName === expected.branch;
}

function planStackRegistration(
  { parent, topic }: Publication,
  observedTopicHead: string,
  parentGroups: StackMembership,
  topicGroups: StackMembership
): Registration {
  // The topic lookup can see an append that happened after the parent lookup.
  if (
    topicGroups.some(({ pull_requests }) =>
      pull_requests.some(
        ({ number }, index) => number === parent.pr && pull_requests[index + 1]?.number === topic.pr
      )
    )
  )
    return { kind: 'registered' };
  if (observedTopicHead !== topic.head || topicGroups.length > 0) return { kind: 'unregistered' };
  if (parentGroups.length === 0) return { kind: 'write', members: [parent.pr, topic.pr] };
  const [group] = parentGroups;
  if (parentGroups.length === 1 && group.pull_requests.at(-1)?.number === parent.pr)
    return { kind: 'write', members: [topic.pr], stack: group.number };
  return { kind: 'unregistered' };
}
