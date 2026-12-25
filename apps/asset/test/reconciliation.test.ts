import { Effect, Fiber, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'vitest';
import { Cleanup, CleanupBytes, CleanupFailure } from '../src/capabilities/cleanup/index.js';
import {
  decideFile,
  type FileIdentity,
  type FileOutcome,
  Reconciliation,
  type ReconciliationFailure,
  reconciliationLayer,
  ReconciliationStore,
  type StoredFile,
  StoredFiles,
} from '../src/capabilities/reconciliation/index.js';
import { capabilityTests } from './helpers/tags.js';

const file = (name: string): StoredFile => ({
  key: name,
  identity: name.startsWith('unknown')
    ? null
    : name.startsWith('materialized')
      ? { kind: 'materialized', assetId: 'asset', materializedId: name }
      : { kind: 'candidate', candidateId: name },
});
const nameOf = (identity: FileIdentity) =>
  identity.kind === 'candidate'
    ? identity.candidateId
    : identity.kind === 'materialized'
      ? identity.materializedId
      : identity.sourceId;

/** Files live in memory. Cleanup reclaims the queued ones, unless `reclaim` says otherwise. */
function reconciling(
  outcomes: Readonly<Record<string, FileOutcome | null>>,
  {
    due = 0,
    quarantined = 0,
    reclaim = () => true,
  }: { due?: number; quarantined?: number; reclaim?: () => boolean } = {}
) {
  const present = new Set(Object.keys(outcomes));
  const queue = new Set<string>(Array.from({ length: due }, (_, index) => `due-${index}`));
  const fenced: string[] = [];
  const settled: string[] = [];
  const drop = (name: string) => {
    fenced.push(name);
    present.delete(name);
  };
  const layer = reconciliationLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(StoredFiles, {
          identify: file,
          list: (after) =>
            Effect.sync(() => {
              const names = [...present].sort().filter((name) => after === null || name > after);
              const page = names.slice(0, 2);
              return { files: page.map(file), next: names.length > 2 ? (page[1] ?? null) : null };
            }),
        }),
        Layer.succeed(ReconciliationStore, {
          settle: (files) =>
            Effect.sync(() =>
              files.map((identity) => {
                const name = nameOf(identity);
                settled.push(name);
                const outcome = outcomes[name] ?? 'unowned';
                if (outcome === 'queued') queue.add(name);
                return outcome;
              })
            ),
          outstanding: () => Effect.sync(() => ({ due: queue.size, quarantined })),
          live: () => Effect.die('unused'),
        }),
        Layer.succeed(Cleanup, {
          run: (limit) =>
            Effect.sync(() => {
              const names = [...queue].slice(0, limit);
              if (!reclaim()) return { completed: 0, failed: names.length };
              for (const name of names) {
                queue.delete(name);
                drop(name);
              }
              return { completed: names.length, failed: 0 };
            }),
          expireCommands: () => Effect.die('unused'),
          expireOwnerFences: () => Effect.die('unused'),
        }),
        Layer.succeed(CleanupBytes, {
          reclaim: (target) =>
            Effect.sync(() =>
              drop(target.kind === 'candidate' ? target.candidateId : target.sourceId)
            ),
          reclaimMaterialized: (_assetId, ids) => Effect.sync(() => ids.forEach(drop)),
        })
      )
    )
  );
  const use = <A>(
    effect: (service: Reconciliation['Service']) => Effect.Effect<A, ReconciliationFailure>,
    passing = 0
  ) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-01-01T00:00:00Z'));
        const running = yield* Effect.forkChild(Reconciliation.use(effect));
        yield* TestClock.adjust(passing);
        return yield* Fiber.join(running);
      }).pipe(Effect.provide(Layer.merge(layer, TestClock.layer())))
    );
  return { use, fenced, settled, present };
}

describe('file decisions after a restore', capabilityTests, () => {
  it.each([
    [{ asset: 'missing', inUse: false, cleanup: 'none' }, 'unowned'],
    [{ asset: 'missing', inUse: true, cleanup: 'completed' }, 'unowned'],
    [{ asset: 'live', inUse: true, cleanup: 'none' }, 'in-use'],
    [{ asset: 'live', inUse: true, cleanup: 'open' }, 'in-use'],
    [{ asset: 'live', inUse: true, cleanup: 'completed' }, 'in-use'],
    [{ asset: 'live', inUse: false, cleanup: 'open' }, 'waiting'],
    [{ asset: 'live', inUse: false, cleanup: 'completed' }, 'reclaim'],
    [{ asset: 'live', inUse: false, cleanup: 'none' }, 'unrecorded'],
    [{ asset: 'deleted', inUse: false, cleanup: 'open' }, 'waiting'],
    [{ asset: 'deleted', inUse: false, cleanup: 'completed' }, 'reclaim'],
    [{ asset: 'deleted', inUse: false, cleanup: 'none' }, 'reclaim'],
  ] as const)('%o is %s', (record, decision) => {
    expect(decideFile(record)).toBe(decision);
  });
});

describe('reconciliation after a restore', capabilityTests, () => {
  it('reclaims what came back and reports only what it leaves', async () => {
    const test = reconciling({
      used: 'in-use',
      later: 'waiting',
      queued: 'queued',
      'materialized-lost': 'unfenced',
      lost: 'unfenced',
      stranger: 'unowned',
      surprise: 'unrecorded',
      'unknown-layout': null,
    });
    expect(await test.use((service) => service.run())).toEqual({
      _tag: 'Reconciled',
      reclaimed: 3,
      waiting: 1,
      unowned: ['stranger'],
      unrecorded: expect.toSatisfy(
        (keys: string[]) => [...keys].sort().join() === 'surprise,unknown-layout'
      ),
    });
    expect([...test.fenced].sort()).toEqual(['lost', 'materialized-lost', 'queued']);
    expect([...test.present].sort()).toEqual([
      'later',
      'stranger',
      'surprise',
      'unknown-layout',
      'used',
    ]);
  });

  it('finishes all due cleanup before it looks at the files', async () => {
    const test = reconciling({}, { due: 25 });
    expect(await test.use((service) => service.run())).toMatchObject({
      _tag: 'Reconciled',
      reclaimed: 0,
    });
    expect(test.fenced).toHaveLength(25);
  });

  it.each([0, 1])(
    'stops at quarantined cleanup with %i others due, without touching a file',
    async (due) => {
      const test = reconciling(
        { lost: 'unfenced' },
        {
          due,
          quarantined: 2,
          reclaim: () => false,
        }
      );
      expect(await test.use((service) => service.run())).toEqual({
        _tag: 'Unfinished',
        due,
        quarantined: 2,
      });
      expect(test.settled).toEqual([]);
    }
  );

  it('waits for failing cleanup and gives up after 10 minutes without progress', async () => {
    const test = reconciling({}, { due: 3, reclaim: () => false });
    expect(await test.use((service) => service.run(), 600_000)).toEqual({
      _tag: 'Unfinished',
      due: 3,
      quarantined: 0,
    });
  });

  it('goes on once failing cleanup recovers', async () => {
    let attempts = 0;
    const test = reconciling({}, { due: 3, reclaim: () => ++attempts > 4 });
    expect(await test.use((service) => service.run(), 4_000)).toMatchObject({ _tag: 'Reconciled' });
  });

  it('does not claim success while files keep coming back', async () => {
    const test = reconciling({ stubborn: 'unfenced' });
    test.present.delete = () => false;
    expect(await test.use((service) => service.run())).toEqual({
      _tag: 'Unfinished',
      due: 1,
      quarantined: 0,
    });
  });

  it('purges reported files, except those with an owner by now', async () => {
    const test = reconciling({
      stranger: 'unowned',
      'materialized-stranger': 'unowned',
      claimed: 'in-use',
      other: 'unowned',
    });
    const keys = ['stranger', 'stranger', 'materialized-stranger', 'claimed', 'unknown-layout'];
    expect(await test.use((service) => service.purgeUnowned(keys))).toEqual({
      purged: 2,
      skipped: 2,
    });
    expect(test.fenced).toEqual(['stranger', 'materialized-stranger']);
    expect(test.present).toContain('other');
  });

  it('reports a failed cleanup with its operation', async () => {
    const broken = reconciliationLayer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(Cleanup, {
            run: () => Effect.fail(new CleanupFailure({ operation: 'claim', cause: 'offline' })),
            expireCommands: () => Effect.die('unused'),
            expireOwnerFences: () => Effect.die('unused'),
          }),
          Layer.succeed(CleanupBytes, {
            reclaim: () => Effect.die('unused'),
            reclaimMaterialized: () => Effect.die('unused'),
          }),
          Layer.succeed(StoredFiles, { identify: file, list: () => Effect.die('unused') }),
          Layer.succeed(ReconciliationStore, {
            settle: () => Effect.die('unused'),
            outstanding: () => Effect.die('unused'),
            live: () => Effect.die('unused'),
          })
        )
      )
    );
    await expect(
      Effect.runPromise(Reconciliation.use((service) => service.run()).pipe(Effect.provide(broken)))
    ).rejects.toMatchObject({ _tag: 'ReconciliationFailure', operation: 'claim' });
  });
});
