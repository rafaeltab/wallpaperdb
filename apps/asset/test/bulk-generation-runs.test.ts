import { Effect, Layer, ManagedRuntime } from 'effect';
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
import { controlledBulkGenerationStore } from './fixtures/controlled-bulk-generation.js';
import { capabilityTests } from './helpers/tags.js';

const revision = 'revision-a';
function configuration(): MaterializationConfiguration {
  const resolved = resolveMaterialization({
    types: {
      wallpaper: [
        { w: 1920, h: 1080, format: 'inherit', range: 'sdr', gamut: 'srgb' },
        { w: 1280, h: 720, format: 'inherit', range: 'sdr', gamut: 'srgb' },
      ],
    },
    limits: initialRenditionLimits,
    reuse: initialReuseQualityGate,
  });
  if (resolved.kind === 'invalid') throw new Error(resolved.reason);
  return { revision, targets: resolved.targets };
}
const active = configuration();
const [configured, other] = active.targets.wallpaper ?? [];
if (!configured || !other) throw new Error('Expected two configured wallpaper targets');
const outcome = (target: string) => ({ target, revision, kind: 'materialized' as const });
/** Outcomes that leave an Asset with nothing to generate under the revision. */
const settled = [outcome(configured.identity), outcome(other.identity)];

function harness(options: { runWindow?: number; populationPage?: number } = {}) {
  let skew = 0;
  const store = controlledBulkGenerationStore({ now: () => Date.now() + skew });
  store.activate(revision);
  const runtime = ManagedRuntime.make(
    makeBulkGenerationLayer(active, options).pipe(
      Layer.provide(Layer.succeed(BulkGenerationStore, store.port))
    )
  );
  const use = <A, E>(f: (bulk: BulkGenerationPort) => Effect.Effect<A, E>) =>
    runtime.runPromise(BulkGeneration.use(f));
  /** A ready plan over the scope. */
  const ready = async (scope: PlanScope) => {
    const created = await use((bulk) => bulk.plan({ idempotencyKey: crypto.randomUUID(), scope }));
    if (created.kind !== 'created') throw new Error(`Expected a plan, got ${created.kind}`);
    while ((await use((bulk) => bulk.advance())).progressed);
    return created.plan;
  };
  const start = (planId: string, idempotencyKey: string = crypto.randomUUID()) =>
    use((bulk) => bulk.start({ idempotencyKey, planId }));
  const started = async (scope: PlanScope) => {
    const plan = await ready(scope);
    const outcome = await start(plan.planId);
    if (outcome.kind !== 'started') throw new Error(`Expected a run, got ${outcome.kind}`);
    return outcome.run;
  };
  const execute = () => use((bulk) => bulk.execute());
  /** Executes until nothing progresses. */
  const drain = async () => {
    while ((await execute()).progressed);
  };
  const read = async (runId: string) => {
    const outcome = await use((bulk) => bulk.run(runId));
    if (outcome.kind !== 'run') throw new Error('Expected the run');
    return outcome;
  };
  return {
    store,
    use,
    ready,
    start,
    started,
    execute,
    drain,
    read,
    expireLeases: () => {
      skew += 30001;
    },
    close: () => runtime.dispose(),
  };
}
const wallpapers = { kind: 'asset-types', assetTypes: ['wallpaper'] } as const;

describe('bulk generation runs', capabilityTests, () => {
  it('runs a started plan to completed, generating only Assets with new work', async () => {
    const bulk = harness();
    try {
      const first = bulk.store.addAsset('wallpaper');
      const current = bulk.store.addAsset('wallpaper', settled);
      const second = bulk.store.addAsset('wallpaper');
      const run = await bulk.started(wallpapers);
      expect(run.state).toBe('planned');
      await bulk.drain();
      expect(bulk.store.pendingGenerations().sort()).toEqual([first, second].sort());
      expect(bulk.store.schedules(current)).toBe(0);
      expect((await bulk.read(run.runId)).run.state).toBe('running');
      bulk.store.finishGeneration(first);
      bulk.store.finishGeneration(second);
      await bulk.drain();
      expect((await bulk.read(run.runId)).run).toMatchObject({
        state: 'completed',
        progress: { assets: 3, dispatched: 2, skipped: 1, completed: 2, failed: 0 },
      });
    } finally {
      await bulk.close();
    }
  });

  it('quarantines a terminally failed file, shows it, and completes the others', async () => {
    const bulk = harness();
    try {
      const failing = bulk.store.addAsset('wallpaper');
      const passing = bulk.store.addAsset('wallpaper');
      const run = await bulk.started(wallpapers);
      await bulk.drain();
      const failure = {
        kind: 'targets' as const,
        targets: [{ target: configured.identity, reason: 'output-limit-exceeded' as const }],
      };
      bulk.store.finishGeneration(failing, failure);
      bulk.store.finishGeneration(passing);
      await bulk.drain();
      const read = await bulk.read(run.runId);
      expect(read.run).toMatchObject({
        state: 'completed-with-failures',
        progress: { completed: 1, failed: 1 },
      });
      expect(read.failures).toEqual([{ assetId: failing, failedAt: expect.any(Date), failure }]);
    } finally {
      await bulk.close();
    }
  });

  it('never restarts failed work when its status is read', async () => {
    const bulk = harness();
    try {
      const failing = bulk.store.addAsset('wallpaper');
      const run = await bulk.started(wallpapers);
      await bulk.drain();
      bulk.store.finishGeneration(failing, { kind: 'exhausted' });
      await bulk.drain();
      await bulk.read(run.runId);
      await bulk.drain();
      expect(bulk.store.schedules(failing)).toBe(1);
      expect(bulk.store.pendingGenerations()).toEqual([]);
    } finally {
      await bulk.close();
    }
  });

  it('returns the same run when a started plan is started again', async () => {
    const bulk = harness();
    try {
      const plan = await bulk.ready(wallpapers);
      const first = await bulk.start(plan.planId, 'key-a');
      if (first.kind !== 'started') throw new Error('Expected a run');
      expect(await bulk.start(plan.planId, 'key-a')).toEqual({ kind: 'replayed', run: first.run });
      expect(await bulk.start(plan.planId, 'key-b')).toEqual({
        kind: 'already-started',
        run: first.run,
      });
      expect(await bulk.use((port) => port.inspect(plan.planId, {}))).toMatchObject({
        kind: 'plan',
        runId: first.run.runId,
      });
    } finally {
      await bulk.close();
    }
  });

  it('names the unfinished run that overlaps a start', async () => {
    const bulk = harness();
    try {
      const assetId = bulk.store.addAsset('wallpaper');
      const first = await bulk.started(wallpapers);
      const plan = await bulk.ready({ kind: 'asset-ids', assetIds: [assetId] });
      expect(await bulk.start(plan.planId)).toEqual({
        kind: 'overlapping-run',
        runId: first.runId,
      });
    } finally {
      await bulk.close();
    }
  });

  it.each([
    ['an invalid idempotency key', 'plan_x', ' '],
    ['an invalid plan ID', 'plan x', 'key'],
  ])('rejects %s before storing anything', async (_name, planId, key) => {
    const bulk = harness();
    try {
      expect(await bulk.start(planId, key)).toEqual({
        kind: 'rejected',
        reason: 'invalid-request',
      });
    } finally {
      await bulk.close();
    }
  });

  it('rejects starting a plan that is still planning', async () => {
    const bulk = harness();
    try {
      const created = await bulk.use((port) =>
        port.plan({ idempotencyKey: crypto.randomUUID(), scope: wallpapers })
      );
      if (created.kind !== 'created') throw new Error('Expected a plan');
      expect(await bulk.start(created.plan.planId)).toEqual({
        kind: 'rejected',
        reason: 'plan-not-ready',
      });
    } finally {
      await bulk.close();
    }
  });

  it('generates Assets with one new target or an output of a target no longer configured', async () => {
    const bulk = harness();
    try {
      const partial = bulk.store.addAsset('wallpaper', [outcome(configured.identity)]);
      const retired = bulk.store.addAsset('wallpaper', [...settled, outcome('retired-target')]);
      bulk.store.addAsset('wallpaper', settled);
      const run = await bulk.started(wallpapers);
      await bulk.drain();
      expect(bulk.store.pendingGenerations().sort()).toEqual([partial, retired].sort());
      expect((await bulk.read(run.runId)).run.progress).toMatchObject({
        dispatched: 2,
        skipped: 1,
      });
    } finally {
      await bulk.close();
    }
  });

  it('refuses a start key already used to start another plan', async () => {
    const bulk = harness();
    try {
      bulk.store.addAsset('wallpaper');
      const first = await bulk.ready({
        kind: 'asset-ids',
        assetIds: [bulk.store.addAsset('wallpaper')],
      });
      const second = await bulk.ready({
        kind: 'asset-ids',
        assetIds: [bulk.store.addAsset('wallpaper')],
      });
      const key = crypto.randomUUID();
      expect((await bulk.start(first.planId, key)).kind).toBe('started');
      expect(await bulk.start(second.planId, key)).toEqual({
        kind: 'rejected',
        reason: 'idempotency-conflict',
      });
    } finally {
      await bulk.close();
    }
  });

  it('reports progress for a pass that only settles finished files', async () => {
    const bulk = harness();
    try {
      const [done, running] = [bulk.store.addAsset('wallpaper'), bulk.store.addAsset('wallpaper')];
      const run = await bulk.started(wallpapers);
      await bulk.drain();
      expect(bulk.store.pendingGenerations()).toEqual([done, running]);
      bulk.store.finishGeneration(done ?? '');
      expect(await bulk.execute()).toEqual({ progressed: true });
      expect(await bulk.execute()).toEqual({ progressed: false });
      bulk.store.finishGeneration(running ?? '');
      expect(await bulk.execute()).toEqual({ progressed: true });
      expect((await bulk.read(run.runId)).run.state).toBe('completed');
    } finally {
      await bulk.close();
    }
  });

  it('keeps at most the window of files running', async () => {
    const bulk = harness({ runWindow: 2 });
    try {
      const assets = Array.from({ length: 5 }, () => bulk.store.addAsset('wallpaper'));
      const run = await bulk.started(wallpapers);
      await bulk.drain();
      expect(bulk.store.pendingGenerations()).toEqual(assets.slice(0, 2));
      expect(await bulk.execute()).toEqual({ progressed: false });
      bulk.store.finishGeneration(assets[0] ?? '');
      await bulk.drain();
      expect(bulk.store.pendingGenerations()).toEqual([assets[1], assets[2]]);
      expect((await bulk.read(run.runId)).running.map((file) => file.assetId)).toEqual([
        assets[1],
        assets[2],
      ]);
    } finally {
      await bulk.close();
    }
  });

  it('continues past population pages whose Assets need nothing', async () => {
    const bulk = harness({ populationPage: 2 });
    try {
      for (let index = 0; index < 5; index++) bulk.store.addAsset('wallpaper', settled);
      const last = bulk.store.addAsset('wallpaper');
      const run = await bulk.started(wallpapers);
      await bulk.drain();
      expect(bulk.store.pendingGenerations()).toEqual([last]);
      bulk.store.finishGeneration(last);
      await bulk.drain();
      expect((await bulk.read(run.runId)).run).toMatchObject({
        state: 'completed',
        progress: { skipped: 5, completed: 1 },
      });
    } finally {
      await bulk.close();
    }
  });

  it('plans and regenerates an Asset whose per-Asset generation is quarantined', async () => {
    const bulk = harness();
    try {
      const exhausted = bulk.store.addAsset('wallpaper', settled);
      bulk.store.addAsset('wallpaper', settled);
      bulk.store.quarantine(exhausted);
      const plan = await bulk.ready(wallpapers);
      expect(await bulk.use((port) => port.inspect(plan.planId, {}))).toMatchObject({
        summaries: expect.arrayContaining([
          expect.objectContaining({
            target: configured.identity,
            applicable: 2,
            new: 1,
            unchanged: 1,
          }),
          expect.objectContaining({ target: other.identity, applicable: 2, new: 1, unchanged: 1 }),
        ]),
      });
      const outcome = await bulk.start(plan.planId);
      if (outcome.kind !== 'started') throw new Error('Expected a run');
      await bulk.drain();
      expect(bulk.store.pendingGenerations()).toEqual([exhausted]);
      expect(bulk.store.schedules(exhausted)).toBe(2);
    } finally {
      await bulk.close();
    }
  });

  it('leaves Assets created after the high-water mark to per-Asset generation', async () => {
    const bulk = harness();
    try {
      bulk.store.addAsset('wallpaper', settled);
      const plan = await bulk.ready(wallpapers);
      const later = bulk.store.addAsset('wallpaper');
      const outcome = await bulk.start(plan.planId);
      if (outcome.kind !== 'started') throw new Error('Expected a run');
      await bulk.drain();
      expect(bulk.store.schedules(later)).toBe(0);
      expect((await bulk.read(outcome.run.runId)).run.state).toBe('completed');
    } finally {
      await bulk.close();
    }
  });

  it('completes a run after its executor stops mid-run and another claims it', async () => {
    const bulk = harness({ runWindow: 1 });
    try {
      const first = bulk.store.addAsset('wallpaper');
      const second = bulk.store.addAsset('wallpaper');
      const run = await bulk.started(wallpapers);
      const claimed = await Effect.runPromise(bulk.store.port.claimRun(revision));
      if (!claimed) throw new Error('Expected the run to be claimed');
      // The executor that claimed it stopped; no other executor claims it until the lease lapses.
      expect(await bulk.execute()).toEqual({ progressed: false });
      bulk.expireLeases();
      await bulk.drain();
      bulk.store.finishGeneration(first);
      await bulk.drain();
      bulk.store.finishGeneration(second);
      await bulk.drain();
      expect((await bulk.read(run.runId)).run).toMatchObject({
        state: 'completed',
        progress: { dispatched: 2, completed: 2 },
      });
      expect([bulk.store.schedules(first), bulk.store.schedules(second)]).toEqual([1, 1]);
    } finally {
      await bulk.close();
    }
  });

  it('reports an unknown run as unavailable and executes nothing without a run', async () => {
    const bulk = harness();
    try {
      expect(await bulk.use((port) => port.run('run_unknown'))).toEqual({ kind: 'unavailable' });
      expect(await bulk.execute()).toEqual({ progressed: false });
    } finally {
      await bulk.close();
    }
  });
});
