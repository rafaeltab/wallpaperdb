import { type Effect, Layer, ManagedRuntime } from 'effect';
import {
  BulkGeneration,
  type BulkGenerationPort,
  BulkGenerationStore,
  makeBulkGenerationLayer,
  type PlanScope,
} from '../../src/capabilities/bulk-generation/index.js';
import type { MaterializationConfiguration } from '../../src/capabilities/materialization/index.js';
import {
  initialRenditionLimits,
  initialReuseQualityGate,
  resolveMaterialization,
} from '../../src/capabilities/sources/index.js';
import { controlledBulkGenerationStore } from './controlled-bulk-generation.js';

/** Bulk generation runs over the controlled store, configured with two wallpaper targets. */
export const revision = 'revision-a';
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
export const [configured, other] = active.targets.wallpaper ?? [];
if (!configured || !other) throw new Error('Expected two configured wallpaper targets');
export const outcome = (target: string) => ({ target, revision, kind: 'materialized' as const });
/** Outcomes that leave an Asset with nothing to generate under the revision. */
export const settled = [outcome(configured.identity), outcome(other.identity)];

export function harness(options: { runWindow?: number; populationPage?: number } = {}) {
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
export const wallpapers = { kind: 'asset-types', assetTypes: ['wallpaper'] } as const;
