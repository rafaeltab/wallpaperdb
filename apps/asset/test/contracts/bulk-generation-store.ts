import { randomUUID } from 'node:crypto';
import { Effect, Exit } from 'effect';
import { expect, it, type TestOptions } from 'vitest';
import type {
  BulkGenerationStorePort,
  FileFailure,
  PlanningWork,
  PlanScope,
  PopulationAsset,
  TargetSummary,
} from '../../src/capabilities/bulk-generation/index.js';

export interface BulkGenerationStoreHarness {
  readonly port: BulkGenerationStorePort;
  /** The active materialization revision. */
  readonly revision: string;
  /** Activates a configuration as another replica would, with target identities per type. */
  readonly activate: (
    revision: string,
    targets?: Readonly<Record<string, readonly string[]>>
  ) => Promise<void>;
  /** Creates an owned Asset with the given settled target outcomes. */
  readonly addAsset: (
    assetType: string,
    outcomes?: PopulationAsset['outcomes'],
    applicationId?: string
  ) => Promise<string>;
  readonly deleteAsset: (assetId: string) => Promise<void>;
  /** Lets the plan's planning lease lapse, as when its worker crashes. */
  readonly expireLease: (planId: string) => Promise<void>;
  /** Lets the run's lease lapse, as when its worker crashes. */
  readonly expireRunLease: (runId: string) => Promise<void>;
  /** Schedules the Asset's per-Asset generation again, as a Source change does. */
  readonly reschedule: (assetId: string) => Promise<void>;
  /** Per-Asset generation finishes its latest schedule: completed, or quarantined with the
   * failure. */
  readonly finishGeneration: (assetId: string, failure?: FileFailure) => Promise<void>;
  /** The Asset's per-Asset generation exhausted its attempts before any run. */
  readonly quarantine: (assetId: string) => Promise<void>;
  readonly close: () => Promise<void>;
}

export const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
const summary = (assetType: string, target: string, counts: Partial<TargetSummary> = {}) => ({
  assetType,
  target,
  configured: true,
  applicable: 0,
  new: 0,
  unchanged: 0,
  retired: 0,
  ...counts,
});
/** Each case owns a unique Asset type, so cases sharing a store never see each other's Assets. */
export const uniqueType = () => `type_${randomUUID().slice(0, 8)}`;

export async function create(
  harness: BulkGenerationStoreHarness,
  scope: PlanScope,
  summaries: readonly TargetSummary[] = []
) {
  const created = await run(
    harness.port.create({
      planId: `plan_${randomUUID()}`,
      idempotencyKey: randomUUID(),
      request: JSON.stringify(scope),
      revision: harness.revision,
      scope,
      summaries,
    })
  );
  if (created.kind !== 'created') throw new Error(`Expected a plan, got ${created.kind}`);
  return created.plan;
}
/** Claims until the given plan is claimed, finishing the other plans it meets. */
export async function claim(harness: BulkGenerationStoreHarness, planId: string) {
  for (let index = 0; index < 50; index++) {
    const work = await run(harness.port.claim(harness.revision));
    if (!work) return undefined;
    if (work.planId === planId) return work;
    await run(
      harness.port.record(work, { cursor: work.cursor, assets: 0, summaries: [], done: true })
    );
  }
  return undefined;
}
async function populationOf(harness: BulkGenerationStoreHarness, work: PlanningWork) {
  return (await run(harness.port.population(work, 100))).map((asset) => asset.assetId);
}

export function bulkGenerationStoreContract(
  options: TestOptions,
  make: () => Promise<BulkGenerationStoreHarness>
) {
  const withHarness =
    (test: (harness: BulkGenerationStoreHarness) => Promise<void>) => async () => {
      const harness = await make();
      try {
        await test(harness);
      } finally {
        await harness.close();
      }
    };

  it(
    'binds a plan to its revision and leaves Assets created after its high-water mark out',
    options,
    withHarness(async (harness) => {
      const type = uniqueType();
      const first = await harness.addAsset(type);
      const second = await harness.addAsset(type);
      const plan = await create(harness, { kind: 'asset-types', assetTypes: [type] });
      await harness.addAsset(type);
      expect(plan).toMatchObject({ revision: harness.revision, state: 'planning', assets: 0 });
      const work = await claim(harness, plan.planId);
      if (!work) throw new Error('Expected the plan to be claimed');
      expect(work.highWaterMark).toBe(plan.highWaterMark);
      expect(await populationOf(harness, work)).toEqual([first, second]);
    })
  );

  it(
    'replays an equal request and rejects a different request under the same key',
    options,
    withHarness(async (harness) => {
      const key = randomUUID();
      const draft = {
        planId: `plan_${randomUUID()}`,
        idempotencyKey: key,
        request: 'request-a',
        revision: harness.revision,
        scope: { kind: 'asset-types', assetTypes: [uniqueType()] } as const,
        summaries: [],
      };
      const created = await run(harness.port.create(draft));
      if (created.kind !== 'created') throw new Error('Expected a plan');
      expect(await run(harness.port.create({ ...draft, planId: `plan_${randomUUID()}` }))).toEqual({
        kind: 'replayed',
        plan: created.plan,
      });
      expect(await run(harness.port.create({ ...draft, request: 'request-b' }))).toEqual({
        kind: 'idempotency-conflict',
      });
      expect(await run(harness.port.replay(key, 'request-a'))).toEqual({
        kind: 'replayed',
        plan: created.plan,
      });
      expect(await run(harness.port.replay(key, 'request-b'))).toEqual({
        kind: 'idempotency-conflict',
      });
      expect(await run(harness.port.replay(randomUUID(), 'request-a'))).toBeUndefined();
    })
  );

  it(
    'reads the activated revision and its target identities per Asset type',
    options,
    withHarness(async (harness) => {
      await harness.activate('another-revision', { wallpaper: ['a', 'b'], picture: [] });
      try {
        expect(await run(harness.port.active())).toEqual({
          revision: 'another-revision',
          targets: { wallpaper: ['a', 'b'], picture: [] },
        });
      } finally {
        await harness.activate(harness.revision);
      }
    })
  );

  it(
    'refuses a new plan while another materialization revision is active',
    options,
    withHarness(async (harness) => {
      await harness.activate('another-revision');
      try {
        expect(
          await run(
            harness.port.create({
              planId: `plan_${randomUUID()}`,
              idempotencyKey: randomUUID(),
              request: 'request',
              revision: harness.revision,
              scope: { kind: 'asset-types', assetTypes: [uniqueType()] },
              summaries: [],
            })
          )
        ).toEqual({ kind: 'configuration-changed' });
      } finally {
        await harness.activate(harness.revision);
      }
    })
  );

  it(
    'claims planning only under the active revision',
    options,
    withHarness(async (harness) => {
      const plan = await create(harness, { kind: 'asset-types', assetTypes: [uniqueType()] });
      await harness.activate('another-revision');
      try {
        expect(await run(harness.port.claim('another-revision'))).toBeUndefined();
      } finally {
        await harness.activate(harness.revision);
      }
      expect(await claim(harness, plan.planId)).toMatchObject({ planId: plan.planId, cursor: 0 });
    })
  );

  it(
    'includes only named, undeleted Assets of an explicit scope with their settled outcomes',
    options,
    withHarness(async (harness) => {
      const type = uniqueType();
      const outcomes = [{ target: 't1', revision: 'r1', kind: 'materialized' as const }];
      const kept = await harness.addAsset(type, outcomes);
      const deleted = await harness.addAsset(type);
      await harness.addAsset(type);
      await harness.deleteAsset(deleted);
      const plan = await create(harness, {
        kind: 'asset-ids',
        assetIds: [kept, deleted, 'asset_unknown'],
      });
      const work = await claim(harness, plan.planId);
      if (!work) throw new Error('Expected the plan to be claimed');
      const page = await run(harness.port.population(work, 100));
      expect(page).toEqual([
        {
          assetId: kept,
          assetType: type,
          position: expect.any(Number),
          outcomes,
          quarantined: false,
        },
      ]);
    })
  );

  it(
    'adds recorded summaries and advances the cursor until planning finishes',
    options,
    withHarness(async (harness) => {
      const type = uniqueType();
      const first = await harness.addAsset(type);
      const second = await harness.addAsset(type);
      const plan = await create(harness, { kind: 'asset-types', assetTypes: [type] }, [
        summary(type, 't1'),
      ]);
      const claimed = await claim(harness, plan.planId);
      if (!claimed) throw new Error('Expected the plan to be claimed');
      const [firstAsset] = await run(harness.port.population(claimed, 1));
      expect(firstAsset?.assetId).toBe(first);
      const next = await run(
        harness.port.record(claimed, {
          cursor: firstAsset?.position ?? 0,
          assets: 1,
          summaries: [summary(type, 't1', { applicable: 1, new: 1 })],
          done: false,
        })
      );
      expect(await populationOf(harness, next)).toEqual([second]);
      await run(
        harness.port.record(next, {
          cursor: next.highWaterMark,
          assets: 1,
          summaries: [
            summary(type, 't1', { applicable: 1, unchanged: 1 }),
            summary(type, 'old', { configured: false, retired: 1 }),
          ],
          done: true,
        })
      );
      const read = await run(harness.port.read(plan.planId));
      expect(read).toMatchObject({
        plan: { state: 'planned', assets: 2, plannedAt: expect.any(Date) },
        activeRevision: harness.revision,
      });
      expect(await run(harness.port.summaries(plan.planId, undefined, 10))).toEqual([
        summary(type, 'old', { configured: false, retired: 1 }),
        summary(type, 't1', { applicable: 2, new: 1, unchanged: 1 }),
      ]);
      expect(await claim(harness, plan.planId)).toBeUndefined();
    })
  );

  it(
    'pages summaries after a key in Asset type and target order',
    options,
    withHarness(async (harness) => {
      const type = uniqueType();
      const other = `${type}_z`;
      const plan = await create(harness, { kind: 'asset-types', assetTypes: [type, other] }, [
        summary(other, 'a'),
        summary(type, 'b'),
        summary(type, 'a'),
      ]);
      const first = await run(harness.port.summaries(plan.planId, undefined, 2));
      expect(first.map((item) => [item.assetType, item.target])).toEqual([
        [type, 'a'],
        [type, 'b'],
      ]);
      const rest = await run(
        harness.port.summaries(plan.planId, { assetType: type, target: 'b' }, 2)
      );
      expect(rest.map((item) => [item.assetType, item.target])).toEqual([[other, 'a']]);
    })
  );

  it(
    'refuses to record under a lost lease and keeps the new holder progressing',
    options,
    withHarness(async (harness) => {
      const plan = await create(harness, { kind: 'asset-types', assetTypes: [uniqueType()] });
      const stale = await claim(harness, plan.planId);
      if (!stale) throw new Error('Expected the plan to be claimed');
      await harness.expireLease(plan.planId);
      const current = await claim(harness, plan.planId);
      if (!current) throw new Error('Expected the plan to be claimed again');
      const page = { cursor: 0, assets: 0, summaries: [], done: true };
      expect(Exit.isFailure(await Effect.runPromiseExit(harness.port.record(stale, page)))).toBe(
        true
      );
      await run(harness.port.record(current, page));
      expect((await run(harness.port.read(plan.planId)))?.plan.state).toBe('planned');
    })
  );

  it(
    'makes a released plan claimable again at once from its cursor',
    options,
    withHarness(async (harness) => {
      const type = uniqueType();
      await harness.addAsset(type);
      const second = await harness.addAsset(type);
      const plan = await create(harness, { kind: 'asset-types', assetTypes: [type] });
      const claimed = await claim(harness, plan.planId);
      if (!claimed) throw new Error('Expected the plan to be claimed');
      const [first] = await run(harness.port.population(claimed, 1));
      const next = await run(
        harness.port.record(claimed, {
          cursor: first?.position ?? 0,
          assets: 1,
          summaries: [],
          done: false,
        })
      );
      await run(harness.port.release(next));
      const resumed = await claim(harness, plan.planId);
      if (!resumed) throw new Error('Expected the released plan to be claimed');
      expect(await populationOf(harness, resumed)).toEqual([second]);
    })
  );

  it(
    'reports an unknown plan as absent',
    options,
    withHarness(async (harness) => {
      expect(await run(harness.port.read('plan_unknown'))).toBeUndefined();
    })
  );

  it(
    'reports an Asset whose per-Asset generation is quarantined',
    options,
    withHarness(async (harness) => {
      const type = uniqueType();
      const quarantined = await harness.addAsset(type);
      const healthy = await harness.addAsset(type);
      await harness.quarantine(quarantined);
      const plan = await create(harness, { kind: 'asset-types', assetTypes: [type] });
      const work = await claim(harness, plan.planId);
      if (!work) throw new Error('Expected the plan to be claimed');
      const page = await run(harness.port.population(work, 100));
      expect(page.map((asset) => [asset.assetId, asset.quarantined])).toEqual([
        [quarantined, true],
        [healthy, false],
      ]);
    })
  );
}
