import { Context, Effect, Layer } from 'effect';
import type { Unavailable } from '../job/index.js';
import {
  RebaseHosting,
  RebaseSource,
  type CheckEvidence,
  type PullComparison,
  type ReplayComparison,
} from './contract.js';

export interface PublishedPull {
  readonly pr: number;
  readonly head: string;
}

export type RebaseDestination =
  | { readonly kind: 'branch'; readonly branch: string }
  | ({ readonly kind: 'pr' } & PublishedPull);

export interface RebaseRequest {
  readonly topic: PublishedPull;
  readonly destination: RebaseDestination;
}

interface PinnedComparison extends ReplayComparison {
  readonly branch: string;
  readonly previousTarget: string;
  readonly target: string;
  readonly checks: readonly CheckEvidence[];
}

export type RebaseProgress =
  | { readonly phase: 'pinned'; readonly comparison: PinnedComparison }
  | { readonly phase: 'replayed'; readonly comparison: PinnedComparison; readonly head: string };

export interface CleanRebase extends PublishedPull {
  readonly url: string;
  readonly branch: string;
  readonly previousHead: string;
  readonly previousTarget: string;
  readonly target: string;
  readonly onto: string;
  readonly previousChecks: readonly CheckEvidence[];
}

export type RebaseOutcome =
  | { readonly kind: 'checkpoint'; readonly progress: RebaseProgress }
  | { readonly kind: 'pending' }
  | { readonly kind: 'failed'; readonly reason: string }
  | { readonly kind: 'published'; readonly result: CleanRebase };

export interface ManagedRebase {
  /** Persist checkpoints before calling again. Remote effects can have an uncertain outcome. */
  advance(
    request: RebaseRequest,
    progress?: RebaseProgress,
    history?: readonly CleanRebase[]
  ): Effect.Effect<RebaseOutcome, Unavailable>;
}
export const ManagedRebase = Context.Service<ManagedRebase>('wallpaperdb.factory.ManagedRebase');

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
      // Validate the pinned destination before pushing or changing the target.
      // An already reconciled publication remains complete if its base advances.
      if (remote !== head || topic.target !== target) {
        if ((yield* git.remoteHead(target)) !== onto)
          return failed('Pinned destination head changed');
        if (request.destination.kind === 'pr') {
          const destination = yield* host.observe(request.destination.pr);
          if (!writable(destination) || destination.branch !== target || destination.head !== onto)
            return failed('Destination PR changed before publication');
        }
      }
      if (remote !== head && (yield* git.publish(branch, expectedHead, head)) === 'lease-rejected')
        return pending;

      let current = yield* host.observe(request.topic.pr);
      if ((yield* git.remoteHead(branch)) !== head || current.head !== head) return pending;
      if (!writable(current) || current.branch !== branch)
        return failed('Published PR is no longer writable');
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
          (yield* git.remoteHead(branch)) !== head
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
    return Effect.map(git.replay(progress.comparison), (replay) =>
      replay.kind === 'conflict'
        ? failed('Git could not replay the topic cleanly')
        : checkpoint({ ...progress, phase: 'replayed', head: replay.head })
    );
  };
  return {
    advance: (...args) => advance(...args).pipe(Effect.withSpan('factory.managed-rebase.advance')),
  };
}

function writable(pr: PullComparison) {
  return pr.open && pr.sameRepository;
}
