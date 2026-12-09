import {
  assertResolvedComparison,
  rebaseHostingContract,
  rebaseSourceContract,
} from './fixtures/rebase-contract.js';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import type {
  PullComparison,
  RebaseHosting,
  RebaseRequest,
  RebaseSource,
} from '../src/capabilities/rebase/index.js';
import { managedRebase } from '../src/capabilities/rebase/index.js';
import { Unavailable } from '../src/capabilities/job/index.js';
import { capabilityTests, drivenAdapterUnitTests } from './helpers/tags.js';

const commit = (digit: string) => digit.repeat(40);
const old = commit('a');
const base = commit('b');
const replayed = commit('c');
const oldBase = commit('d');
const conflictBase = commit('9');
const root = commit('1');
const url = 'https://github.com/rafaeltab/wallpaperdb/pull/42';
const request = {
  topic: { pr: 42, head: old },
  destination: { kind: 'branch' as const, branch: 'main' },
};
function fixture(replayHead = replayed, sameTarget = false) {
  let topic: PullComparison = {
    pr: 42,
    url,
    branch: 'topic',
    head: old,
    target: sameTarget ? 'main' : 'old-base',
    targetHead: sameTarget ? base : oldBase,
    open: true,
    sameRepository: true,
    checks: [{ name: 'Build, Lint, and Test', state: 'passed' }],
  };
  const remote = new Map([
    ['topic', old],
    ['main', base],
    ['old-base', topic.targetHead],
  ]);
  const parents = new Map([
    [oldBase, root],
    [old, replayHead === old ? base : topic.targetHead],
    [base, replayHead === old ? oldBase : root],
    [replayed, base],
    [conflictBase, base],
  ]);
  const ancestors = (head: string) => {
    const chain = [];
    for (let commit: string | undefined = head; commit; commit = parents.get(commit))
      chain.push(commit);
    return chain;
  };
  let retargetLost = false;
  let destinationAfterRetarget: string | undefined;
  let advanceOnPush: string | undefined;
  let externalHead: string | undefined;
  let onDestinationRead: (() => void) | undefined;
  let onTopicRead: (() => void) | undefined;
  let onEditGuard: (() => void) | undefined;
  let onBoundaryRead: (() => void) | undefined;
  let onTopicRefRead: (() => void) | undefined;
  let historyIncomplete = false;
  let previousTargetHeads: string[] = [];
  let pushes = 0;
  let publishedClassification: Parameters<RebaseSource['publish']>[3];
  let edits = 0;
  let destinationOpen = true;
  const destination = () => ({
    ...topic,
    pr: 43,
    branch: 'main',
    head: remote.get('main') ?? base,
    open: destinationOpen,
  });
  const observeTopic = Effect.sync(() => {
    const change = onTopicRead;
    onTopicRead = undefined;
    change?.();
    return topic;
  });
  const host: RebaseHosting = {
    observe: (pr) => {
      if (pr === 43) return Effect.sync(destination);
      if (pr === topic.pr) return observeTopic;
      return Effect.fail(new Unavailable({ operation: 'observe-rebase-pull', cause: null }));
    },
    observeComparison: (pr, target, destinationPr) =>
      Effect.flatMap(observeTopic, (topic) => {
        if (topic.pr !== pr || (destinationPr !== undefined && destinationPr !== 43))
          return Effect.fail(
            new Unavailable({ operation: 'observe-rebase-comparison', cause: null })
          );
        const validDestination =
          destinationPr === undefined ||
          (destinationPr === 43 && destinationOpen && target === 'main');
        return Effect.succeed({
          topic,
          destinationHead: validDestination ? remote.get(target) : undefined,
        });
      }),
    targetHistory: (observed) =>
      Effect.sync(() => {
        if (
          !topic.open ||
          observed.pr !== topic.pr ||
          observed.head !== topic.head ||
          observed.target !== topic.target ||
          observed.targetHead !== topic.targetHead
        )
          return { kind: 'changed' };
        if (historyIncomplete) return { kind: 'incomplete' };
        return { kind: 'observed', previousHeads: previousTargetHeads };
      }),
    retarget: ({ pr, branch, head, previousTarget, target, destinationHead, destinationPr }) =>
      Effect.gen(function* () {
        onEditGuard?.();
        if (topic.pr !== pr || (destinationPr !== undefined && destinationPr !== 43))
          return yield* new Unavailable({ operation: 'retarget-rebase-pull', cause: null });
        if (
          !topic.open ||
          !topic.sameRepository ||
          topic.branch !== branch ||
          topic.head !== head ||
          topic.target !== previousTarget ||
          remote.get(target) !== destinationHead ||
          (destinationPr !== undefined && (!destinationOpen || target !== 'main'))
        )
          return false;
        edits++;
        if (destinationAfterRetarget) remote.set(target, destinationAfterRetarget);
        topic = { ...topic, target, targetHead: remote.get(target) ?? base };
        previousTargetHeads = [];
        historyIncomplete = false;
        if (retargetLost)
          yield* new Unavailable({ operation: 'lost-retarget-response', cause: null });
        return true;
      }),
  };
  const source: RebaseSource = {
    retainResolution: ({ expectedHead, onto, boundary }, head) =>
      Effect.sync(() => {
        const candidateHistory = ancestors(head);
        const destinationHistory = new Set(ancestors(onto));
        return (
          head !== expectedHead &&
          candidateHistory.includes(onto) &&
          ancestors(boundary).every(
            (commit) => !candidateHistory.includes(commit) || destinationHistory.has(commit)
          )
        );
      }),
    remoteHead: (branch) =>
      Effect.sync(() => {
        if (branch === 'main' && onDestinationRead) {
          const change = onDestinationRead;
          onDestinationRead = undefined;
          change();
        }
        if (branch === 'topic' && onTopicRefRead) {
          const change = onTopicRefRead;
          onTopicRefRead = undefined;
          change();
        }
        return remote.get(branch);
      }),
    boundary: (head, otherHeads) =>
      Effect.sync(() => {
        const change = onBoundaryRead;
        onBoundaryRead = undefined;
        change?.();
        const known = new Set(otherHeads.flatMap(ancestors));
        return ancestors(head).find((ancestor) => known.has(ancestor));
      }),
    replay: ({ expectedHead, boundary, onto }) =>
      Effect.sync(() => {
        expect(expectedHead).toBe(old);
        expect(boundary).toBe(sameTarget ? base : oldBase);
        if (onto === conflictBase) return { kind: 'conflict' };
        expect(onto).toBe(base);
        return { kind: 'replayed', head: replayHead };
      }),
    publish: (branch, expected, next, classification) =>
      Effect.gen(function* () {
        pushes++;
        publishedClassification = classification;
        if (externalHead) {
          remote.set(branch, externalHead);
          topic = { ...topic, head: externalHead };
        }
        if (remote.get(branch) !== expected) return 'lease-rejected';
        remote.set(branch, next);
        topic = { ...topic, head: next, checks: [] };
        if (advanceOnPush) {
          remote.set('main', advanceOnPush);
          yield* new Unavailable({ operation: 'lost-push-response', cause: null });
        }
        return 'published';
      }),
  };
  return {
    host,
    source,
    setParent: (head: string, parent: string) => parents.set(head, parent),
    service: () => managedRebase(host, source),
    updateTopic: (head: string) => {
      remote.set(topic.branch, head);
      topic = { ...topic, head, checks: [] };
    },
    loseRetargetResponse: () => {
      retargetLost = true;
    },
    moveDestinationOnRetarget: (head: string) => {
      parents.set(head, oldBase);
      destinationAfterRetarget = head;
    },
    setTargetHistory: (previousHeads: string[]) => {
      previousTargetHeads = previousHeads;
    },
    hideEarlierHistory: async () => {
      historyIncomplete = true;
    },
    concurrentPush: (head: string) => {
      externalHead = head;
    },
    losePushWhileDestinationMoves: (head: string, forward: boolean) => {
      parents.set(head, forward ? base : oldBase);
      advanceOnPush = head;
    },
    moveDestination: (head: string) => {
      remote.set('main', head);
      if (topic.target === 'main') topic = { ...topic, targetHead: head };
    },
    retargetTopic: (target: string) => {
      topic = { ...topic, target, targetHead: remote.get(target) ?? base };
    },
    duringDestinationRead: (change: () => void) => {
      onDestinationRead = change;
    },
    duringTopicRead: (change: () => void) => {
      onTopicRead = change;
    },
    beforeGuardedEdit: (change: () => void) => {
      onEditGuard = change;
    },
    closeDestinationPr: () => {
      destinationOpen = false;
    },
    duringBoundaryRead: (change: () => void) => {
      onBoundaryRead = change;
    },
    duringTopicRefRead: (change: () => void) => {
      onTopicRefRead = change;
    },
    get: () => ({ topic, pushes, edits, publishedClassification }),
  };
}
async function prepare(service: ReturnType<typeof managedRebase>, input: RebaseRequest = request) {
  const pinned = await Effect.runPromise(service.advance(input));
  if (pinned.kind !== 'checkpoint') throw new Error('Missing pin');
  const staged = await Effect.runPromise(service.advance(input, pinned.progress));
  if (staged.kind !== 'checkpoint') throw new Error('Missing replay');
  return staged.progress;
}

it(
  'pins the exact destination PR branch and the boundary from an earlier old target',
  capabilityTests,
  async () => {
    const f = fixture();
    const formerTarget = commit('4');
    f.setParent(old, formerTarget);
    f.setParent(formerTarget, oldBase);
    f.setTargetHistory([formerTarget]);
    f.moveDestination(conflictBase);
    const destination = { kind: 'pr', pr: 43, head: base } as const;
    const branch = 'release/base';
    const host: RebaseHosting = {
      ...f.host,
      observe: (pr) =>
        Effect.map(f.host.observe(pr), (pull) =>
          pr === destination.pr ? { ...pull, branch, head: base } : pull
        ),
    };
    const source: RebaseSource = {
      ...f.source,
      remoteHead: (ref) => (ref === branch ? Effect.succeed(base) : f.source.remoteHead(ref)),
    };

    expect(
      await Effect.runPromise(managedRebase(host, source).advance({ ...request, destination }))
    ).toEqual({
      kind: 'checkpoint',
      progress: {
        phase: 'pinned',
        comparison: {
          expectedHead: old,
          boundary: formerTarget,
          onto: base,
          branch: 'topic',
          previousTarget: 'old-base',
          target: branch,
          checks: [{ name: 'Build, Lint, and Test', state: 'passed' }],
        },
      },
    });
  }
);

it(
  'keeps pinning pending when the destination PR and its branch ref disagree',
  capabilityTests,
  async () => {
    const f = fixture();
    const destination = { kind: 'pr', pr: 43, head: base } as const;
    f.duringDestinationRead(() => f.moveDestination(conflictBase));
    const source: RebaseSource = {
      ...f.source,
      boundary: () => Effect.die(new Error('Boundary preparation used a stale destination')),
    };

    expect(
      await Effect.runPromise(managedRebase(f.host, source).advance({ ...request, destination }))
    ).toEqual({
      kind: 'pending',
    });
  }
);

it(
  'keeps pinning pending before preparing the boundary when the old target moves',
  capabilityTests,
  async () => {
    const f = fixture(replayed, true);
    const host: RebaseHosting = {
      ...f.host,
      targetHistory: (topic) =>
        f.host
          .targetHistory(topic)
          .pipe(Effect.tap(() => Effect.sync(() => f.moveDestination(conflictBase)))),
    };
    const source: RebaseSource = {
      ...f.source,
      boundary: () => Effect.die(new Error('Boundary preparation used a stale old target')),
    };

    expect(await Effect.runPromise(managedRebase(host, source).advance(request))).toEqual({
      kind: 'pending',
    });
  }
);

it(
  'recovers publication after losing the retarget response and returns the observed PR head',
  capabilityTests,
  async () => {
    const f = fixture();
    const staged = await prepare(f.service());
    f.loseRetargetResponse();
    await expect(Effect.runPromise(f.service().advance(request, staged))).rejects.toThrow();
    expect(f.get()).toMatchObject({ topic: { head: replayed, target: 'main' } });
    expect(await Effect.runPromise(f.service().advance(request, staged))).toMatchObject({
      kind: 'published',
      result: { pr: 42, url, head: replayed, previousHead: old, onto: base, target: 'main' },
    });
    expect(f.get()).toMatchObject({ pushes: 1, edits: 1 });
  }
);

it('retains a verified resolution in the controlled rebase source', drivenAdapterUnitTests, () => {
  const f = fixture();
  const olderTarget = commit('4');
  const droppedHistory = commit('5');
  const resolved = commit('8');
  f.setParent(olderTarget, root);
  f.setParent(oldBase, olderTarget);
  f.setParent(droppedHistory, olderTarget);
  f.setParent(resolved, root);
  return assertResolvedComparison({
    source: f.source,
    comparison: { expectedHead: old, onto: root, boundary: oldBase },
    droppedHistory,
    otherHistory: commit('e'),
    resolved,
  });
});

it.each(['simple', 'complex'] as const)(
  'reconciles an uncertain %s resolution and publishes the pinned comparison',
  capabilityTests,
  async (classification) => {
    const f = fixture();
    f.moveDestination(conflictBase);
    const resolvedHead = commit('8');
    f.setParent(resolvedHead, conflictBase);
    let accepted = false;
    let reviewed = false;
    const ids = new Set<string>();
    const service = () =>
      managedRebase(f.host, f.source, {
        resolve: ({ id, pr, comparison }) =>
          Effect.gen(function* () {
            ids.add(id);
            expect(pr).toBe(42);
            expect(comparison).toMatchObject({
              expectedHead: old,
              onto: conflictBase,
              boundary: oldBase,
            });
            if (!accepted) {
              accepted = true;
              return yield* new Unavailable({ operation: 'lost-agent-response', cause: null });
            }
            return { kind: 'resolved', head: resolvedHead, classification } as const;
          }),
        review: ({ id }, head) =>
          Effect.sync(() => {
            ids.add(id);
            expect(classification).toBe('complex');
            expect(head).toBe(resolvedHead);
            if (!reviewed) {
              reviewed = true;
              return { kind: 'pending' } as const;
            }
            return { kind: 'reviewed', head } as const;
          }),
      });
    const conflicted = await prepare(service());
    expect(conflicted).toMatchObject({ phase: 'conflicted' });
    expect(f.get().pushes).toBe(0);
    await expect(Effect.runPromise(service().advance(request, conflicted))).rejects.toThrow();
    let resolved = await Effect.runPromise(service().advance(request, conflicted));
    if (classification === 'complex') {
      if (resolved.kind !== 'checkpoint') throw new Error('Missing review checkpoint');
      expect(await Effect.runPromise(service().advance(request, resolved.progress))).toEqual({
        kind: 'pending',
      });
      expect(f.get().pushes).toBe(0);
      resolved = await Effect.runPromise(service().advance(request, resolved.progress));
    }
    if (resolved.kind !== 'checkpoint') throw new Error('Missing resolved head');
    f.loseRetargetResponse();
    await expect(
      Effect.runPromise(service().advance(request, resolved.progress))
    ).rejects.toThrow();
    expect(await Effect.runPromise(service().advance(request, resolved.progress))).toMatchObject({
      kind: 'published',
      result: { pr: 42, head: resolvedHead, target: 'main', classification },
    });
    expect(f.get()).toMatchObject({ pushes: 1, edits: 1, publishedClassification: classification });
    expect(ids.size).toBe(1);
  }
);

it(
  'does not publish an aborted replay reported as resolved by the agent',
  capabilityTests,
  async () => {
    const f = fixture();
    f.moveDestination(conflictBase);
    const service = managedRebase(f.host, f.source, {
      resolve: () => Effect.succeed({ kind: 'resolved', head: old, classification: 'simple' }),
      review: () => Effect.die('Simple resolution should skip focused review'),
    });
    const conflicted = await prepare(service);
    expect(await Effect.runPromise(service.advance(request, conflicted))).toEqual({
      kind: 'failed',
      reason: 'Resolved head does not match the pinned replay boundary',
    });
    expect(f.get()).toMatchObject({
      topic: { head: old, target: 'old-base' },
      pushes: 0,
      edits: 0,
    });
  }
);

it(
  're-observes a rejected lease and preserves the other writer’s head and target',
  capabilityTests,
  async () => {
    const f = fixture();
    const staged = await prepare(f.service());
    const concurrent = commit('e');
    f.concurrentPush(concurrent);
    expect(await Effect.runPromise(f.service().advance(request, staged))).toEqual({
      kind: 'pending',
    });
    expect(await Effect.runPromise(f.service().advance(request, staged))).toMatchObject({
      kind: 'failed',
    });
    expect(f.get()).toMatchObject({
      topic: { head: concurrent, target: 'old-base' },
      pushes: 1,
      edits: 0,
    });
  }
);

it(
  'preserves the target when the pinned destination moves before a metadata-only rebase',
  capabilityTests,
  async () => {
    const f = fixture(old);
    const staged = await prepare(f.service());
    f.moveDestination(commit('e'));
    expect(await Effect.runPromise(f.service().advance(request, staged))).toMatchObject({
      kind: 'failed',
    });
    expect(f.get()).toMatchObject({
      topic: { head: old, target: 'old-base' },
      pushes: 0,
      edits: 0,
    });
  }
);

describe('Controlled rebase source contract', drivenAdapterUnitTests, () => {
  rebaseSourceContract(async () => {
    const f = fixture();
    return {
      source: f.source,
      branch: 'topic',
      expectedHead: old,
      oldBase,
      onto: base,
      conflictingDestination: async () => conflictBase,
      concurrentPush: async () => {
        const current = commit('e');
        f.updateTopic(current);
        return current;
      },
    };
  });
});

describe('Controlled rebase hosting contract', drivenAdapterUnitTests, () => {
  rebaseHostingContract(async (exercise) => {
    const f = fixture();
    const previousHead = commit('f');
    f.setTargetHistory([previousHead]);
    await exercise({
      host: f.host,
      pr: 42,
      head: old,
      previousHead,
      hideEarlierHistory: f.hideEarlierHistory,
      originalTarget: 'old-base',
    });
  });
});

it(
  'reconciles an already-pushed head when the destination advances during an uncertain push',
  capabilityTests,
  async () => {
    const f = fixture();
    const staged = await prepare(f.service());
    f.losePushWhileDestinationMoves(commit('e'), true);
    await expect(Effect.runPromise(f.service().advance(request, staged))).rejects.toThrow();
    expect(f.get()).toMatchObject({ topic: { head: replayed, target: 'old-base' } });
    expect(await Effect.runPromise(f.service().advance(request, staged))).toMatchObject({
      kind: 'published',
      result: { pr: 42, head: replayed, target: 'main', onto: base },
    });
    expect(f.get()).toMatchObject({ pushes: 1, edits: 1 });
  }
);

it.each([false, true])(
  'retains the partial publication while the destination is divergent (same target: %s)',
  capabilityTests,
  async (sameTarget) => {
    const f = fixture(replayed, sameTarget);
    const target = sameTarget ? 'main' : 'old-base';
    const staged = await prepare(f.service());
    f.losePushWhileDestinationMoves(commit('e'), false);
    await expect(Effect.runPromise(f.service().advance(request, staged))).rejects.toThrow();
    expect(await Effect.runPromise(f.service().advance(request, staged))).toEqual({
      kind: 'pending',
    });
    expect(f.get()).toMatchObject({ topic: { head: replayed, target }, pushes: 1, edits: 0 });
    f.moveDestination(base);
    expect(await Effect.runPromise(f.service().advance(request, staged))).toMatchObject({
      kind: 'published',
      result: { pr: 42, head: replayed, target: 'main' },
    });
  }
);

it(
  'revalidates the pinned destination before completing a same-target no-op',
  capabilityTests,
  async () => {
    const f = fixture(old, true);
    const staged = await prepare(f.service());
    f.moveDestination(commit('e'));
    expect(await Effect.runPromise(f.service().advance(request, staged))).toMatchObject({
      kind: 'failed',
    });
    expect(f.get()).toMatchObject({ topic: { head: old, target: 'main' }, pushes: 0, edits: 0 });
  }
);

it(
  'fails a same-target no-op when the final topic observation shows a moved destination',
  capabilityTests,
  async () => {
    const f = fixture(old, true);
    const staged = await prepare(f.service());
    const moved = commit('e');
    f.duringDestinationRead(() => f.duringTopicRead(() => f.moveDestination(moved)));
    expect(await Effect.runPromise(f.service().advance(request, staged))).toEqual({
      kind: 'failed',
      reason: 'Pinned destination comparison changed',
    });
    expect(f.get()).toMatchObject({
      topic: { head: old, target: 'main', targetHead: moved },
      pushes: 0,
      edits: 0,
    });
  }
);

it(
  'holds publication when the topic is pushed during the destination read',
  capabilityTests,
  async () => {
    const f = fixture(old, true);
    const staged = await prepare(f.service());
    f.duringDestinationRead(() => f.updateTopic(conflictBase));
    expect(await Effect.runPromise(f.service().advance(request, staged))).toEqual({
      kind: 'pending',
    });
    expect(f.get()).toMatchObject({
      topic: { head: conflictBase, target: 'main' },
      pushes: 0,
      edits: 0,
    });
  }
);

it('preserves a retarget during the final topic head read', capabilityTests, async () => {
  const f = fixture(old, true);
  const staged = await prepare(f.service());
  f.duringDestinationRead(() => f.duringTopicRefRead(() => f.retargetTopic('external-target')));
  expect(await Effect.runPromise(f.service().advance(request, staged))).toMatchObject({
    kind: 'failed',
  });
  expect(f.get()).toMatchObject({
    topic: { head: old, target: 'external-target' },
    pushes: 0,
    edits: 0,
  });
});

it.each([false, true])(
  'holds the topic when the write comparison shows a moved destination (same target: %s)',
  capabilityTests,
  async (sameTarget) => {
    const f = fixture(replayed, sameTarget);
    const staged = await prepare(f.service());
    f.duringDestinationRead(() => f.duringTopicRead(() => f.moveDestination(conflictBase)));
    expect(await Effect.runPromise(f.service().advance(request, staged))).toMatchObject({
      kind: 'failed',
    });
    expect(f.get()).toMatchObject({
      topic: { head: old, target: sameTarget ? 'main' : 'old-base' },
      pushes: 0,
      edits: 0,
    });
  }
);

it.each(['retarget', 'push', 'destination'])(
  'preserves changes during the final pre-edit reads (%s)',
  capabilityTests,
  async (movement) => {
    const f = fixture();
    const staged = await prepare(f.service());
    f.beforeGuardedEdit(() => {
      if (movement === 'retarget') f.retargetTopic('external-target');
      if (movement === 'push') f.updateTopic(conflictBase);
      if (movement === 'destination') f.moveDestination(conflictBase);
    });
    expect(await Effect.runPromise(f.service().advance(request, staged))).toEqual({
      kind: 'pending',
    });
    expect(f.get()).toMatchObject({
      topic: {
        head: movement === 'push' ? conflictBase : replayed,
        target: movement === 'retarget' ? 'external-target' : 'old-base',
      },
      pushes: 1,
      edits: 0,
    });
  }
);

it(
  'holds publication when the destination PR closes while the final topic is read',
  capabilityTests,
  async () => {
    const f = fixture();
    const input = {
      topic: request.topic,
      destination: { kind: 'pr' as const, pr: 43, head: base },
    };
    const staged = await prepare(f.service(), input);
    f.beforeGuardedEdit(() => f.duringTopicRead(f.closeDestinationPr));
    expect(await Effect.runPromise(f.service().advance(input, staged))).toEqual({
      kind: 'pending',
    });
    expect(f.get()).toMatchObject({
      topic: { head: replayed, target: 'main' },
      pushes: 1,
      edits: 1,
    });
  }
);

it.each([
  { advances: true, movement: 'none', expected: 'published' },
  { advances: false, movement: 'none', expected: 'pending' },
  { advances: true, movement: 'topic', expected: 'pending' },
  { advances: true, movement: 'destination', expected: 'pending' },
])(
  'checks the target head in the final topic observation ($advances, $movement)',
  capabilityTests,
  async ({ advances, movement, expected }) => {
    const f = fixture(replayed, true);
    const staged = await prepare(f.service());
    const later = commit('e');
    f.losePushWhileDestinationMoves(later, advances);
    await expect(Effect.runPromise(f.service().advance(request, staged))).rejects.toThrow();
    f.moveDestination(base);
    f.duringDestinationRead(() =>
      f.duringTopicRead(() => {
        f.moveDestination(later);
        f.duringBoundaryRead(() => {
          if (movement === 'topic') f.updateTopic(conflictBase);
          if (movement === 'destination') f.moveDestination(oldBase);
        });
      })
    );
    expect(await Effect.runPromise(f.service().advance(request, staged))).toMatchObject({
      kind: expected,
    });
    expect(f.get()).toMatchObject({
      topic: { head: movement === 'topic' ? conflictBase : replayed, target: 'main' },
      pushes: 1,
      edits: 0,
    });
  }
);

it.each([old, replayed])(
  'preserves a concurrent topic retarget during the destination read (replayed head: %s)',
  capabilityTests,
  async (head) => {
    const f = fixture(head);
    const staged = await prepare(f.service());
    f.duringDestinationRead(() => f.retargetTopic('external-target'));
    expect(await Effect.runPromise(f.service().advance(request, staged))).toMatchObject({
      kind: 'failed',
    });
    expect(f.get()).toMatchObject({
      topic: { head: old, target: 'external-target' },
      pushes: 0,
      edits: 0,
    });
  }
);

it.each([
  { head: replayed, pushes: 1 },
  { head: old, pushes: 0 },
])(
  'keeps publication pending if the destination diverges during retargeting ($pushes pushes)',
  capabilityTests,
  async ({ head, pushes }) => {
    const f = fixture(head);
    const staged = await prepare(f.service());
    const divergent = commit('e');
    f.moveDestinationOnRetarget(divergent);
    expect(await Effect.runPromise(f.service().advance(request, staged))).toEqual({
      kind: 'pending',
    });
    expect(await Effect.runPromise(f.service().advance(request, staged))).toEqual({
      kind: 'pending',
    });
    expect(f.get()).toMatchObject({
      topic: { head, target: 'main', targetHead: divergent },
      pushes,
      edits: 1,
    });
    f.moveDestination(base);
    expect(await Effect.runPromise(f.service().advance(request, staged))).toMatchObject({
      kind: 'published',
      result: { head, target: 'main', onto: base },
    });
    expect(f.get()).toMatchObject({ pushes, edits: 1 });
  }
);
