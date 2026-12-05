import { Effect, Layer } from 'effect';
import {
  ManagedRebase,
  RebaseHosting,
  RebaseResolver,
  RebaseSource,
  type PullComparison,
  type ConflictRequest,
  type RebaseProgress,
  type RebaseRequest,
} from './contract.js';

export const ManagedRebaseLive = Layer.effect(
  ManagedRebase,
  Effect.gen(function* () {
    return managedRebase(yield* RebaseHosting, yield* RebaseSource, yield* RebaseResolver);
  })
);

const pending = { kind: 'pending' } as const;
const failed = (reason: string) => ({ kind: 'failed' as const, reason });
const checkpoint = (progress: RebaseProgress) => ({ kind: 'checkpoint' as const, progress });

type Replayed = Extract<RebaseProgress, { phase: 'replayed' }>;

interface PublicationComparison {
  readonly topic: PullComparison;
  readonly verifiedDestination: string;
}

function destinationPull(request: RebaseRequest) {
  return request.destination.kind === 'pr' ? request.destination.pr : undefined;
}

function writableBranch<Topic extends Pick<PullComparison, 'open' | 'sameRepository' | 'branch'>>(
  topic: Topic | undefined,
  branch: string
): topic is Topic {
  return topic !== undefined && writable(topic) && topic.branch === branch;
}

function allowedTarget(actual: string, previous: string, target: string) {
  return actual === previous || actual === target;
}

export function managedRebase(
  host: RebaseHosting,
  git: RebaseSource,
  resolver?: RebaseResolver
): ManagedRebase {
  const pinDestination = (destination: RebaseRequest['destination']) =>
    Effect.gen(function* () {
      if (destination.kind === 'pr') {
        const pull = yield* host.observe(destination.pr);
        if (!writable(pull) || pull.head !== destination.head)
          return failed('Destination PR no longer has the proposed open comparison');
        if ((yield* git.remoteHead(pull.branch)) !== pull.head) return pending;
        return { target: pull.branch, onto: pull.head };
      }
      const target = destination.branch;
      const onto = yield* git.remoteHead(target);
      if (!onto) return failed('Destination branch no longer exists');
      return { target, onto };
    });

  const pinReplayBoundary = (topic: PullComparison) =>
    Effect.gen(function* () {
      const observedHistory = yield* host.targetHistory(topic);
      if (observedHistory.kind === 'changed') return pending;
      if (observedHistory.kind === 'incomplete')
        return failed('Could not establish the old target history');
      if ((yield* git.remoteHead(topic.target)) !== topic.targetHead) return pending;

      const boundary = yield* git.boundary(topic.head, [
        topic.targetHead,
        ...observedHistory.previousHeads,
      ]);
      if (!boundary) return failed('Could not establish a unique old replay boundary');
      return { boundary };
    });

  const pin = (request: RebaseRequest) =>
    Effect.gen(function* () {
      const topic = yield* host.observe(request.topic.pr);
      if (!writable(topic) || topic.branch === 'main' || topic.head !== request.topic.head)
        return failed('Topic PR no longer has the proposed open comparison');
      if ((yield* git.remoteHead(topic.branch)) !== topic.head) return pending;

      const destination = yield* pinDestination(request.destination);
      if ('kind' in destination) return destination;
      if (destination.target === topic.branch) return failed('A PR cannot target its own branch');

      const replayBoundary = yield* pinReplayBoundary(topic);
      if ('kind' in replayBoundary) return replayBoundary;
      return checkpoint({
        phase: 'pinned',
        comparison: {
          expectedHead: topic.head,
          boundary: replayBoundary.boundary,
          onto: destination.onto,
          branch: topic.branch,
          previousTarget: topic.target,
          target: destination.target,
          checks: topic.checks,
        },
      });
    });

  const destinationHead = (request: RebaseRequest, target: string) =>
    Effect.gen(function* () {
      const remote = yield* git.remoteHead(target);
      if (request.destination.kind === 'branch') return remote;
      const pull = yield* host.observe(request.destination.pr);
      return writable(pull) && pull.branch === target && pull.head === remote ? remote : undefined;
    });

  const validDestinationHead = (
    head: string | undefined,
    onto: string,
    publicationObserved: boolean
  ) =>
    Effect.gen(function* () {
      if (head === onto) return true;
      return (
        publicationObserved && head !== undefined && (yield* git.boundary(head, [onto])) === onto
      );
    });

  const verifiedDestinationHead = (
    request: RebaseRequest,
    target: string,
    onto: string,
    publicationObserved: boolean
  ) =>
    Effect.gen(function* () {
      const current = yield* destinationHead(request, target);
      if (current === onto) return current;
      if (!(yield* validDestinationHead(current, onto, publicationObserved))) return undefined;
      return (yield* destinationHead(request, target)) === current ? current : undefined;
    });

  const pushPinnedReplay = (request: RebaseRequest, replay: Replayed) =>
    Effect.gen(function* () {
      const { comparison, head, classification } = replay;
      const { branch, expectedHead, previousTarget, target, onto } = comparison;
      if ((yield* destinationHead(request, target)) !== onto)
        return failed('Pinned destination comparison changed before publication');
      const observed = yield* host.observeComparison(
        request.topic.pr,
        target,
        destinationPull(request)
      );
      const source = observed?.topic;
      if (!observed || !writableBranch(source, branch))
        return failed('Topic PR is no longer writable');
      if (!allowedTarget(source.target, previousTarget, target))
        return failed('Topic PR was retargeted by another writer');
      if (source.head !== expectedHead) return pending;
      if (observed.destinationHead !== onto)
        return failed('Pinned destination comparison changed before publication');
      if ((yield* git.publish(branch, expectedHead, head, classification)) === 'lease-rejected')
        return pending;
      return undefined;
    });

  const ensureReplayedHead = (request: RebaseRequest, replay: Replayed) =>
    Effect.gen(function* () {
      const { head, comparison } = replay;
      const { branch, expectedHead, previousTarget, target } = comparison;
      const topic = yield* host.observe(request.topic.pr);
      if (!writableBranch(topic, branch)) return failed('Topic PR is no longer writable');
      const remote = yield* git.remoteHead(branch);
      if (remote !== topic.head) return pending;
      if (!allowedTarget(topic.target, previousTarget, target))
        return failed('Topic PR was retargeted by another writer');
      if (remote === head) return undefined;
      if (remote !== expectedHead) return failed('Topic head changed before publication');
      return yield* pushPinnedReplay(request, replay);
    });

  const readPublishedTopic = (request: RebaseRequest, replay: Replayed) =>
    Effect.gen(function* () {
      if ((yield* git.remoteHead(replay.comparison.branch)) !== replay.head) return undefined;
      const current = yield* host.observe(request.topic.pr);
      return current.head === replay.head ? current : undefined;
    });

  const observePublication = (request: RebaseRequest, replay: Replayed) =>
    Effect.gen(function* () {
      const { head, comparison } = replay;
      const { branch, expectedHead, previousTarget, target, onto } = comparison;
      const current = yield* readPublishedTopic(request, replay);
      if (!current) return pending;
      if (!writableBranch(current, branch)) return failed('Published PR is no longer writable');
      const publicationObserved =
        head !== expectedHead || (previousTarget !== target && current.target === target);
      const verifiedDestination = yield* verifiedDestinationHead(
        request,
        target,
        onto,
        publicationObserved
      );
      if (!verifiedDestination)
        return publicationObserved ? pending : failed('Pinned destination comparison changed');
      // The destination read can overlap an independent push or retarget of the topic.
      const topic = yield* readPublishedTopic(request, replay);
      if (!topic) return pending;
      if (!writableBranch(topic, branch)) return failed('Published PR is no longer writable');
      return { topic, verifiedDestination };
    });

  const ensurePublishedTarget = (
    request: RebaseRequest,
    replay: Replayed,
    observed: PublicationComparison
  ) =>
    Effect.gen(function* () {
      const { head, comparison } = replay;
      const { branch, previousTarget, target, onto } = comparison;
      const { topic, verifiedDestination } = observed;
      if (topic.target === target) return observed;
      if (topic.target !== previousTarget)
        return failed('Published PR was retargeted by another writer');
      if ((yield* destinationHead(request, target)) !== verifiedDestination) return pending;
      if ((yield* git.remoteHead(branch)) !== head) return pending;
      const edited = yield* host.retarget({
        pr: topic.pr,
        branch,
        head,
        previousTarget,
        target,
        destinationHead: verifiedDestination,
        destinationPr: destinationPull(request),
      });
      if (!edited) return pending;
      const updatedDestination = yield* verifiedDestinationHead(request, target, onto, true);
      if (!updatedDestination) return pending;
      const retargeted = yield* readPublishedTopic(request, replay);
      if (!writableBranch(retargeted, branch) || retargeted.target !== target) return pending;
      return { topic: retargeted, verifiedDestination: updatedDestination };
    });

  const reconcilePublishedDestination = (
    request: RebaseRequest,
    replay: Replayed,
    observed: PublicationComparison
  ) =>
    Effect.gen(function* () {
      const { head, comparison } = replay;
      const { branch, expectedHead, previousTarget, target, onto } = comparison;
      const { topic, verifiedDestination } = observed;
      const observedDestination = topic.targetHead;
      if (observedDestination === verifiedDestination) return { topic };
      const observedPublication = head !== expectedHead || previousTarget !== target;
      if (!(yield* validDestinationHead(observedDestination, onto, observedPublication)))
        return observedPublication ? pending : failed('Pinned destination comparison changed');
      // Ancestry verification can fetch objects. Check the same comparison again before completion.
      if ((yield* destinationHead(request, target)) !== observedDestination) return pending;
      const refreshed = yield* readPublishedTopic(request, replay);
      if (
        !writableBranch(refreshed, branch) ||
        refreshed.target !== target ||
        refreshed.targetHead !== observedDestination
      )
        return pending;
      return { topic: refreshed };
    });

  const matchesPublishedPullComparison = (
    request: RebaseRequest,
    replay: Replayed,
    topic: PullComparison
  ) =>
    Effect.gen(function* () {
      const destinationPr = destinationPull(request);
      if (destinationPr === undefined) return true;
      const { branch, target } = replay.comparison;
      const observed = yield* host.observeComparison(request.topic.pr, target, destinationPr);
      if (!observed) return false;
      return (
        writableBranch(observed.topic, branch) &&
        observed.topic.head === replay.head &&
        observed.topic.target === target &&
        observed.destinationHead === topic.targetHead
      );
    });

  const publish = (request: RebaseRequest, replay: Replayed) =>
    Effect.gen(function* () {
      const pushOutcome = yield* ensureReplayedHead(request, replay);
      if (pushOutcome) return pushOutcome;
      const observed = yield* observePublication(request, replay);
      if ('kind' in observed) return observed;
      const targeted = yield* ensurePublishedTarget(request, replay, observed);
      if ('kind' in targeted) return targeted;
      const reconciled = yield* reconcilePublishedDestination(request, replay, targeted);
      if ('kind' in reconciled) return reconciled;
      const { topic } = reconciled;
      if (!(yield* matchesPublishedPullComparison(request, replay, topic))) return pending;

      const { comparison, head, classification } = replay;
      const { branch, expectedHead, previousTarget, target, onto } = comparison;
      return {
        kind: 'published',
        result: {
          pr: topic.pr,
          url: topic.url,
          head,
          branch,
          previousHead: expectedHead,
          previousTarget,
          target,
          onto,
          previousChecks: comparison.checks,
          ...(classification && { classification }),
        },
      } as const;
    });
  const advance: ManagedRebase['advance'] = (request, progress) => {
    if (!progress) return pin(request);
    if (progress.phase === 'replayed') return publish(request, progress);
    const comparison = progress.comparison;
    if (progress.phase === 'conflicted' || progress.phase === 'reviewing') {
      if (!resolver) return Effect.succeed(failed('Conflict resolver is unavailable'));
      const conflict: ConflictRequest = { pr: request.topic.pr, comparison, id: progress.id };
      const invalidResolution = failed('Resolved head does not match the pinned replay boundary');
      return Effect.gen(function* () {
        if (progress.phase === 'reviewing') {
          const review = yield* resolver.review(conflict, progress.head);
          if (review.kind !== 'reviewed') return review;
          if (
            review.head !== progress.head &&
            !(yield* git.retainResolution(comparison, review.head))
          )
            return invalidResolution;
          return checkpoint({
            phase: 'replayed',
            comparison,
            head: review.head,
            classification: 'complex',
          });
        }
        const resolution = yield* resolver.resolve(conflict);
        if (resolution.kind !== 'resolved') return resolution;
        if (!(yield* git.retainResolution(comparison, resolution.head))) return invalidResolution;
        if (resolution.classification === 'complex')
          return checkpoint({ ...progress, phase: 'reviewing', head: resolution.head });
        return checkpoint({
          phase: 'replayed',
          comparison,
          head: resolution.head,
          classification: 'simple',
        });
      });
    }
    return Effect.map(git.replay(comparison), (replay) => {
      switch (replay.kind) {
        case 'conflict':
          return checkpoint({
            phase: 'conflicted',
            comparison,
            id:
              request.actionId ??
              `${request.topic.pr}:${comparison.expectedHead}:${comparison.onto}:${comparison.target}`,
          });
        case 'unsupported-history':
          return failed('Topic contains merge commits and needs reconciliation');
        case 'replayed':
          return checkpoint({ ...progress, phase: 'replayed', head: replay.head });
      }
    });
  };
  return {
    advance: (...args) => advance(...args).pipe(Effect.withSpan('factory.managed-rebase.advance')),
  };
}

function writable(pr: Pick<PullComparison, 'open' | 'sameRepository'>) {
  return pr.open && pr.sameRepository;
}

export function validBranchName(value: string) {
  return (
    value.length <= 255 &&
    !value.startsWith('-') &&
    !value.includes('..') &&
    !value.includes('@{') &&
    !value.endsWith('.') &&
    Array.from(value).every((character) => {
      const code = character.charCodeAt(0);
      return code > 32 && code !== 127 && !'~^:?*[\\'.includes(character);
    }) &&
    value.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock'))
  );
}
