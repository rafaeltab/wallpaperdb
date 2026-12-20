import { type Effect, Layer, ManagedRuntime } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  BulkGeneration,
  type BulkGenerationPort,
  BulkGenerationStore,
  makeBulkGenerationLayer,
  type PlanScope,
} from '../src/capabilities/bulk-generation/index.js';
import type { MaterializationConfiguration } from '../src/capabilities/materialization/index.js';
import {
  initialRenditionLimits,
  initialReuseQualityGate,
  resolveMaterialization,
} from '../src/capabilities/sources/index.js';
import { bulkGenerationControlContract } from './contracts/bulk-generation-controls.js';
import { bulkGenerationRunContract } from './contracts/bulk-generation-runs.js';
import {
  type BulkGenerationStoreHarness,
  bulkGenerationStoreContract,
} from './contracts/bulk-generation-store.js';
import { controlledBulkGenerationStore } from './fixtures/controlled-bulk-generation.js';
import { capabilityTests } from './helpers/tags.js';

const sdr = (w: number, h: number, format = 'inherit') => ({
  w,
  h,
  format,
  range: 'sdr',
  gamut: 'srgb',
});
function configuration(revision: string): MaterializationConfiguration {
  const resolved = resolveMaterialization({
    types: { wallpaper: [sdr(1920, 1080), sdr(1280, 720)], picture: [sdr(24, 24, 'webp')] },
    limits: initialRenditionLimits,
    reuse: initialReuseQualityGate,
  });
  if (resolved.kind === 'invalid') throw new Error(resolved.reason);
  return { revision, targets: resolved.targets };
}
const active = configuration('revision-a');
const identityOf = (type: string, width: number) => {
  const target = active.targets[type]?.find((item) => item.request.width === width);
  if (!target) throw new Error('Expected a configured target');
  return target.identity;
};
const large = identityOf('wallpaper', 1920);
const small = identityOf('wallpaper', 1280);
const picture = identityOf('picture', 24);
const counts = (
  assetType: string,
  target: string,
  values: { applicable?: number; new?: number; unchanged?: number; retired?: number } = {}
) => ({
  assetType,
  target,
  configured: true,
  applicable: 0,
  new: 0,
  unchanged: 0,
  retired: 0,
  ...values,
});

const targetsOf = ({ targets }: MaterializationConfiguration) =>
  Object.fromEntries(
    Object.entries(targets).map(([type, items]) => [type, items.map((item) => item.identity)])
  );

function harness(
  options: {
    populationPage?: number;
    pagesPerAdvance?: number;
    replica?: MaterializationConfiguration;
    store?: ReturnType<typeof controlledBulkGenerationStore>;
  } = {}
) {
  const store = options.store ?? controlledBulkGenerationStore();
  if (!options.store) store.activate('revision-a', targetsOf(active));
  const runtime = ManagedRuntime.make(
    makeBulkGenerationLayer(options.replica ?? active, options).pipe(
      Layer.provide(Layer.succeed(BulkGenerationStore, store.port))
    )
  );
  const use = <A, E>(f: (bulk: BulkGenerationPort) => Effect.Effect<A, E>) =>
    runtime.runPromise(BulkGeneration.use(f));
  const plan = (scope: PlanScope, idempotencyKey: string = crypto.randomUUID()) =>
    use((bulk) => bulk.plan({ idempotencyKey, scope }));
  const created = async (scope: PlanScope) => {
    const outcome = await plan(scope);
    if (outcome.kind !== 'created') throw new Error(`Expected a plan, got ${outcome.kind}`);
    return outcome.plan;
  };
  const finish = async () => {
    for (let index = 0; index < 100; index++)
      if (!(await use((bulk) => bulk.advance())).progressed) return;
    throw new Error('Planning did not finish');
  };
  const inspect = (
    planId: string,
    page: { after?: { assetType: string; target: string }; limit?: number } = {}
  ) => use((bulk) => bulk.inspect(planId, page));
  return { store, use, plan, created, finish, inspect, close: () => runtime.dispose() };
}

const storeHarness = async (): Promise<BulkGenerationStoreHarness> => {
  let skew = 0;
  const store = controlledBulkGenerationStore({ now: () => Date.now() + skew });
  store.activate('revision-a');
  return {
    port: store.port,
    revision: 'revision-a',
    activate: async (revision, targets) => store.activate(revision, targets),
    addAsset: async (type, outcomes, applicationId) =>
      store.addAsset(type, outcomes, applicationId),
    deleteAsset: async (assetId) => store.deleteAsset(assetId),
    expireLease: async () => {
      skew += 30001;
    },
    expireRunLease: async () => {
      skew += 30001;
    },
    reschedule: async (assetId) => store.reschedule(assetId),
    finishGeneration: async (assetId, failure) => store.finishGeneration(assetId, failure),
    quarantine: async (assetId) => store.quarantine(assetId),
    close: async () => undefined,
  };
};
bulkGenerationStoreContract(capabilityTests, storeHarness);
bulkGenerationRunContract(capabilityTests, storeHarness);
bulkGenerationControlContract(capabilityTests, storeHarness);

describe('bulk generation planning', capabilityTests, () => {
  it('shows the active revision and how many targets each Asset type configures', async () => {
    const bulk = harness();
    try {
      expect(await bulk.use((port) => port.configuration())).toEqual({
        revision: 'revision-a',
        assetTypes: [
          { assetType: 'picture', targets: 1 },
          { assetType: 'wallpaper', targets: 2 },
        ],
      });
    } finally {
      await bulk.close();
    }
  });

  it('shows the activated configuration even on a replica configured otherwise', async () => {
    const store = controlledBulkGenerationStore();
    const bulk = harness({ store });
    try {
      expect(await bulk.use((port) => port.configuration())).toBeUndefined();
      store.activate('revision-b', { poster: ['a', 'b', 'c'] });
      expect(await bulk.use((port) => port.configuration())).toEqual({
        revision: 'revision-b',
        assetTypes: [{ assetType: 'poster', targets: 3 }],
      });
    } finally {
      await bulk.close();
    }
  });

  it('replays a plan for an Asset type the configuration has since dropped', async () => {
    const store = controlledBulkGenerationStore();
    store.activate('revision-a', targetsOf(active));
    const before = harness({ store });
    const after = harness({
      store,
      replica: { revision: 'revision-b', targets: { wallpaper: active.targets.wallpaper ?? [] } },
    });
    try {
      const original = await before.plan({ kind: 'asset-types', assetTypes: ['picture'] }, 'key-1');
      store.activate('revision-b', { wallpaper: [large, small] });
      expect(original.kind).toBe('created');
      expect(await after.plan({ kind: 'asset-types', assetTypes: ['picture'] }, 'key-1')).toEqual(
        original.kind === 'created' && { kind: 'replayed', plan: original.plan }
      );
      expect(
        await after.plan({ kind: 'asset-types', assetTypes: ['picture', 'wallpaper'] }, 'key-1')
      ).toEqual({ kind: 'rejected', reason: 'idempotency-conflict' });
      expect(await after.plan({ kind: 'asset-types', assetTypes: ['picture'] }, 'key-2')).toEqual({
        kind: 'rejected',
        reason: 'unknown-asset-type',
      });
    } finally {
      await before.close();
      await after.close();
    }
  });

  it('records a plan with the active revision and lists its configured targets while planning', async () => {
    const bulk = harness();
    try {
      bulk.store.addAsset('wallpaper');
      const plan = await bulk.created({ kind: 'asset-types', assetTypes: ['wallpaper'] });
      expect(plan).toMatchObject({ revision: 'revision-a', highWaterMark: 1, state: 'planning' });
      expect(await bulk.inspect(plan.planId)).toEqual({
        kind: 'plan',
        plan,
        readiness: 'planning',
        activeRevision: 'revision-a',
        summaries: [counts('wallpaper', large), counts('wallpaper', small)].sort((a, b) =>
          a.target < b.target ? -1 : 1
        ),
      });
    } finally {
      await bulk.close();
    }
  });

  it('counts a target as applicable unless it was found inapplicable under the plan revision', async () => {
    const bulk = harness();
    try {
      bulk.store.addAsset('wallpaper', [
        { target: large, revision: 'revision-a', kind: 'materialized' },
        { target: small, revision: 'revision-a', kind: 'inapplicable' },
      ]);
      bulk.store.addAsset('wallpaper', [
        { target: large, revision: 'revision-a', kind: 'failed' },
        { target: small, revision: 'revision-a', kind: 'unqualified' },
      ]);
      bulk.store.addAsset('wallpaper', [
        { target: large, revision: 'revision-old', kind: 'inapplicable' },
        { target: small, revision: 'revision-a', kind: 'source' },
        { target: '{"retired":true}', revision: 'revision-old', kind: 'materialized' },
      ]);
      bulk.store.addAsset('picture');
      const plan = await bulk.created({ kind: 'asset-types', assetTypes: ['wallpaper'] });
      await bulk.finish();
      const inspected = await bulk.inspect(plan.planId);
      expect(inspected).toMatchObject({
        readiness: 'ready',
        plan: { state: 'planned', assets: 3 },
      });
      expect(inspected.kind === 'plan' && inspected.summaries).toEqual(
        [
          counts('wallpaper', large, { applicable: 3, new: 2, unchanged: 1 }),
          counts('wallpaper', small, { applicable: 1, unchanged: 1 }),
          { ...counts('wallpaper', '{"retired":true}', { retired: 1 }), configured: false },
        ].sort((a, b) => (a.target < b.target ? -1 : 1))
      );
    } finally {
      await bulk.close();
    }
  });

  it('summarizes a population larger than one page exactly once per Asset', async () => {
    const bulk = harness({ populationPage: 3, pagesPerAdvance: 1 });
    try {
      for (let index = 0; index < 5; index++) bulk.store.addAsset('picture');
      const plan = await bulk.created({ kind: 'asset-types', assetTypes: ['picture'] });
      expect(await bulk.use((port) => port.advance())).toEqual({ progressed: true });
      expect(await bulk.inspect(plan.planId)).toMatchObject({
        readiness: 'planning',
        plan: { assets: 3 },
      });
      await bulk.finish();
      expect(await bulk.inspect(plan.planId)).toMatchObject({
        readiness: 'ready',
        plan: { assets: 5 },
        summaries: [counts('picture', picture, { applicable: 5, new: 5 })],
      });
    } finally {
      await bulk.close();
    }
  });

  it('summarizes explicit Assets under the targets of their own types', async () => {
    const bulk = harness();
    try {
      const pictureAsset = bulk.store.addAsset('picture');
      bulk.store.addAsset('wallpaper');
      const plan = await bulk.created({
        kind: 'asset-ids',
        assetIds: [pictureAsset, 'asset_missing'],
      });
      await bulk.finish();
      expect(await bulk.inspect(plan.planId)).toMatchObject({
        plan: {
          assets: 1,
          scope: { kind: 'asset-ids', assetIds: [pictureAsset, 'asset_missing'].sort() },
        },
        summaries: [counts('picture', picture, { applicable: 1, new: 1 })],
      });
    } finally {
      await bulk.close();
    }
  });

  it('pages target summaries with a continuation key and a bounded size', async () => {
    const bulk = harness();
    try {
      const plan = await bulk.created({
        kind: 'asset-types',
        assetTypes: ['wallpaper', 'picture'],
      });
      const first = await bulk.inspect(plan.planId, { limit: 2 });
      if (first.kind !== 'plan') throw new Error('Expected the plan');
      expect(first.summaries.map((item) => item.assetType)).toEqual(['picture', 'wallpaper']);
      expect(first.next).toEqual({
        assetType: 'wallpaper',
        target: first.summaries[1]?.target,
      });
      const rest = await bulk.inspect(plan.planId, {
        limit: 2,
        ...(first.next ? { after: first.next } : {}),
      });
      expect(rest.kind === 'plan' && rest.summaries.length).toBe(1);
      expect(rest.kind === 'plan' && rest.next).toBeUndefined();
      const single = await bulk.inspect(plan.planId, { limit: 1 });
      expect(single.kind === 'plan' && single.next).toEqual({
        assetType: 'picture',
        target: first.summaries[0]?.target,
      });
      const clamped = await bulk.inspect(plan.planId, { limit: 1000 });
      expect(clamped.kind === 'plan' && clamped.summaries.length).toBe(3);
    } finally {
      await bulk.close();
    }
  });

  it('reports a plan as stale once another revision is active', async () => {
    const bulk = harness();
    try {
      const plan = await bulk.created({ kind: 'asset-types', assetTypes: ['wallpaper'] });
      await bulk.finish();
      bulk.store.activate('revision-b');
      expect(await bulk.inspect(plan.planId)).toMatchObject({
        readiness: 'stale',
        activeRevision: 'revision-b',
      });
      expect(await bulk.plan({ kind: 'asset-types', assetTypes: ['wallpaper'] })).toEqual({
        kind: 'rejected',
        reason: 'configuration-changed',
      });
    } finally {
      await bulk.close();
    }
  });

  it('replays an equal request, however ordered, and rejects a different one under its key', async () => {
    const bulk = harness();
    try {
      const first = await bulk.plan(
        { kind: 'asset-types', assetTypes: ['wallpaper', 'picture'] },
        'key-1'
      );
      const replay = await bulk.plan(
        { kind: 'asset-types', assetTypes: ['picture', 'wallpaper', 'picture'] },
        'key-1'
      );
      expect(first.kind).toBe('created');
      expect(replay).toEqual({ kind: 'replayed', plan: first.kind === 'created' && first.plan });
      expect(await bulk.plan({ kind: 'asset-types', assetTypes: ['picture'] }, 'key-1')).toEqual({
        kind: 'rejected',
        reason: 'idempotency-conflict',
      });
    } finally {
      await bulk.close();
    }
  });

  it.each([
    ['an empty scope', { kind: 'asset-types', assetTypes: [] }, 'key', 'invalid-request'],
    [
      'more Asset IDs than one plan accepts',
      { kind: 'asset-ids', assetIds: Array.from({ length: 501 }, (_, index) => `asset_${index}`) },
      'key',
      'invalid-request',
    ],
    [
      'a malformed Asset ID',
      { kind: 'asset-ids', assetIds: ['asset 1'] },
      'key',
      'invalid-request',
    ],
    [
      'a malformed Asset ID among valid ones',
      { kind: 'asset-ids', assetIds: ['asset_1', 'asset 2'] },
      'key',
      'invalid-request',
    ],
    [
      'more Asset types than one plan accepts',
      {
        kind: 'asset-types',
        assetTypes: Array.from({ length: 33 }, (_, index) => `type_${index}`),
      },
      'key',
      'invalid-request',
    ],
    [
      'a malformed idempotency key',
      { kind: 'asset-types', assetTypes: ['wallpaper'] },
      'a key',
      'invalid-request',
    ],
    [
      'an unknown Asset type',
      { kind: 'asset-types', assetTypes: ['poster'] },
      'key',
      'unknown-asset-type',
    ],
    [
      'an unknown Asset type among known ones',
      { kind: 'asset-types', assetTypes: ['wallpaper', 'poster'] },
      'key',
      'unknown-asset-type',
    ],
  ] as const)('rejects %s', async (_name, scope, key, reason) => {
    const bulk = harness();
    try {
      expect(await bulk.plan(scope, key)).toEqual({ kind: 'rejected', reason });
    } finally {
      await bulk.close();
    }
  });

  it('accepts the largest explicit scope', async () => {
    const bulk = harness();
    try {
      const assetIds = Array.from({ length: 500 }, (_, index) => `asset_${index}`);
      expect((await bulk.plan({ kind: 'asset-ids', assetIds })).kind).toBe('created');
    } finally {
      await bulk.close();
    }
  });

  it('reports no progress when no plan awaits planning', async () => {
    const bulk = harness();
    try {
      expect(await bulk.use((port) => port.advance())).toEqual({ progressed: false });
    } finally {
      await bulk.close();
    }
  });

  it('reports an unknown plan as unavailable', async () => {
    const bulk = harness();
    try {
      expect(await bulk.inspect('plan_unknown')).toEqual({ kind: 'unavailable' });
    } finally {
      await bulk.close();
    }
  });
});
