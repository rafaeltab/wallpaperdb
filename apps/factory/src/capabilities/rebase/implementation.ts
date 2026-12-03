import { Effect, Layer } from 'effect';
import {
  ManagedRebase,
  RebaseHosting,
  RebaseSource,
  type CleanRebase,
  type PullComparison,
  type RebaseProgress,
  type RebaseRequest,
} from './contract.js';

export const ManagedRebaseLive = Layer.effect(
  ManagedRebase,
  Effect.gen(function* () {
    return managedRebase(yield* RebaseHosting, yield* RebaseSource);
  })
);

const pending = { kind: 'pending' } as const;
const failed = (reason: string) => ({ kind: 'failed' as const, reason });
const checkpoint = (progress: RebaseProgress) => ({ kind: 'checkpoint' as const, progress });

export function managedRebase(host: RebaseHosting, git: RebaseSource): ManagedRebase {
  const pin = (request: RebaseRequest, history: readonly CleanRebase[]) =>
    Effect.gen(function* () {
      const topic = yield* host.observe(request.topic.pr);
      if (!writable(topic) || topic.branch === 'main' || topic.head !== request.topic.head)
        return failed('Topic PR no longer has the proposed open comparison');
      if ((yield* git.remoteHead(topic.branch)) !== topic.head) return pending;
      const destination = request.destination;
      let target: string;
      let onto: string | undefined;
      if (destination.kind === 'pr') {
        const pull = yield* host.observe(destination.pr);
        if (!writable(pull) || pull.head !== destination.head)
          return failed('Destination PR no longer has the proposed open comparison');
        if ((yield* git.remoteHead(pull.branch)) !== pull.head) return pending;
        target = pull.branch;
        onto = pull.head;
      } else {
        target = destination.branch;
        onto = yield* git.remoteHead(target);
        if (!onto) return failed('Destination branch no longer exists');
      }
      if (target === topic.branch) return failed('A PR cannot target its own branch');

      const observedHistory = yield* host.targetHistory(topic);
      if (observedHistory.kind === 'changed') return pending;
      if (observedHistory.kind === 'incomplete')
        return failed('Could not establish the old target history');
      if ((yield* git.remoteHead(topic.target)) !== topic.targetHead) return pending;

      const olderBaseHeads = history
        .filter((rebase) => rebase.branch === topic.target && rebase.head !== rebase.previousHead)
        .map((rebase) => rebase.previousHead);
      const oldTopicBase = [...history]
        .reverse()
        .find(
          (rebase) =>
            rebase.pr === topic.pr && rebase.head === topic.head && rebase.target === topic.target
        );
      const boundary = yield* git.boundary(topic.head, [
        topic.targetHead,
        ...(oldTopicBase ? [oldTopicBase.onto] : []),
        ...olderBaseHeads,
        ...observedHistory.previousHeads,
      ]);
      if (!boundary) return failed('Could not establish a unique old replay boundary');
      return checkpoint({
        phase: 'pinned',
        comparison: {
          expectedHead: topic.head,
          boundary,
          onto,
          branch: topic.branch,
          previousTarget: topic.target,
          target,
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

  const destinationStillValid = (
    request: RebaseRequest,
    target: string,
    onto: string,
    publicationObserved: boolean
  ) =>
    Effect.gen(function* () {
      const current = yield* destinationHead(request, target);
      if (current === onto) return true;
      return (
        publicationObserved &&
        current !== undefined &&
        (yield* git.boundary(current, [onto])) === onto
      );
    });

  const publish = (
    request: RebaseRequest,
    { comparison, head }: Extract<RebaseProgress, { phase: 'replayed' }>
  ) =>
    Effect.gen(function* () {
      const { branch, expectedHead, previousTarget, target, onto } = comparison;
      const topic = yield* host.observe(request.topic.pr);
      if (!writable(topic) || topic.branch !== branch)
        return failed('Topic PR is no longer writable');
      const remote = yield* git.remoteHead(branch);
      if (remote !== topic.head) return pending;
      if (topic.target !== previousTarget && topic.target !== target)
        return failed('Topic PR was retargeted by another writer');
      if (remote !== head && remote !== expectedHead)
        return failed('Topic head changed before publication');
      if (remote !== head) {
        if ((yield* destinationHead(request, target)) !== onto)
          return failed('Pinned destination comparison changed before publication');
        if ((yield* git.publish(branch, expectedHead, head)) === 'lease-rejected') return pending;
      }

      let current = yield* host.observe(request.topic.pr);
      if ((yield* git.remoteHead(branch)) !== head || current.head !== head) return pending;
      if (!writable(current) || current.branch !== branch)
        return failed('Published PR is no longer writable');
      const publicationObserved =
        head !== expectedHead || (previousTarget !== target && current.target === target);
      if (!(yield* destinationStillValid(request, target, onto, publicationObserved)))
        return publicationObserved ? pending : failed('Pinned destination comparison changed');
      if (current.target !== target) {
        if (current.target !== previousTarget)
          return failed('Published PR was retargeted by another writer');
        yield* host.retarget(current.pr, target);
        current = yield* host.observe(request.topic.pr);
        if (
          !writable(current) ||
          current.branch !== branch ||
          current.target !== target ||
          current.head !== head ||
          (yield* git.remoteHead(branch)) !== head ||
          !(yield* destinationStillValid(request, target, onto, true))
        )
          return pending;
      }
      return {
        kind: 'published',
        result: {
          pr: current.pr,
          url: current.url,
          head,
          branch,
          previousHead: expectedHead,
          previousTarget,
          target,
          onto,
          previousChecks: comparison.checks,
        },
      } as const;
    });
  const advance: ManagedRebase['advance'] = (request, progress, history = []) => {
    if (!progress) return pin(request, history);
    if (progress.phase === 'replayed') return publish(request, progress);
    return Effect.map(git.replay(progress.comparison), (replay) => {
      switch (replay.kind) {
        case 'conflict':
          return failed('Git could not replay the topic cleanly');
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

function writable(pr: PullComparison) {
  return pr.open && pr.sameRepository;
}

export function validBranchName(value: string) {
  return (
    value.length <= 255 &&
    /^[A-Za-z0-9][A-Za-z0-9/_.-]*$/.test(value) &&
    !value.includes('..') &&
    !value.endsWith('.') &&
    value.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock'))
  );
}
