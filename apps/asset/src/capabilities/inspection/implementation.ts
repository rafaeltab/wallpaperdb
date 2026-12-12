import { Clock, Effect, Layer } from 'effect';
import {
  RenditionProcessor,
  resolveRenditionLimits,
  type RenditionLimits,
} from '../sources/index.js';
import {
  Inspection,
  InspectionStore,
  SupplementaryInspector,
  type MetadataOutcome,
} from './contract.js';
import { capabilitySnapshot, completelyKnown, sourceCharacteristics } from './snapshot.js';

/** Retry hints stay within one short polling interval and never claim a terminal outcome. */
const maxRetryAfterSeconds = 30;

export function makeInspectionLayer(limits?: Partial<RenditionLimits>) {
  const resolvedLimits = resolveRenditionLimits(limits);
  return Layer.effect(
    Inspection,
    Effect.gen(function* () {
      const store = yield* InspectionStore;
      const inspector = yield* SupplementaryInspector;
      // Published capabilities read the same qualification declaration as delivery.
      const { qualification } = yield* RenditionProcessor;
      return Inspection.of({
        capabilities: Effect.fn('asset.inspection.capabilities')(function* (assetId) {
          const asset = yield* store.describe(assetId);
          return asset
            ? ({
                kind: 'capabilities',
                snapshot: capabilitySnapshot(asset, qualification, resolvedLimits),
              } as const)
            : ({ kind: 'unavailable' } as const);
        }),
        metadata: Effect.fn('asset.inspection.metadata')(function* (assetId) {
          const asset = yield* store.describe(assetId);
          const source = asset?.sources.find((s) => s.sourceId === asset.defaultSourceId);
          if (!asset || !source) return { kind: 'unavailable' } as const;
          const { inspection } = source;
          if (!inspection.facts) {
            if (inspection.status === 'uninspectable') return { kind: 'uninspectable' } as const;
            if (inspection.status === 'failed') return { kind: 'failed' } as const;
            const now = yield* Clock.currentTimeMillis;
            const remaining = inspection.retryAt === undefined ? 0 : inspection.retryAt - now;
            return {
              kind: 'pending',
              retryAfterSeconds: Math.min(
                maxRetryAfterSeconds,
                Math.max(1, Math.ceil(remaining / 1000))
              ),
            } satisfies MetadataOutcome;
          }
          const characteristics = sourceCharacteristics(source.facts, inspection.facts);
          return {
            kind: 'metadata',
            metadata: {
              assetId,
              revision: asset.deliveryRevision,
              readiness: completelyKnown(characteristics) ? 'ready' : 'original-only',
              width: source.facts.width,
              height: source.facts.height,
              ...characteristics,
              motion: source.facts.animation ? 'animated' : 'static',
              capabilities: capabilitySnapshot(asset, qualification, resolvedLimits),
            },
          } satisfies MetadataOutcome;
        }),
        run: Effect.fn('asset.inspection.run')(function* (limit) {
          let completed = 0,
            failed = 0;
          // Each Source is claimed only once its inspection slot is held, so its lease covers
          // inspection rather than waiting for shared native capacity.
          for (let index = 0; index < Math.max(1, Math.min(100, Math.floor(limit))); index++) {
            const result = yield* inspector.reserve(
              Effect.gen(function* () {
                const [work] = yield* store.claim(1);
                if (!work) return 'idle' as const;
                const outcome = yield* inspector.inspect(work).pipe(
                  Effect.map((outcome) => ({ outcome })),
                  Effect.catch(() => Effect.succeed(undefined))
                );
                if (!outcome) {
                  yield* store.failed(work);
                  return 'failed' as const;
                }
                yield* store.completed(work, outcome.outcome);
                return 'completed' as const;
              })
            );
            if (result === 'idle') break;
            if (result === 'completed') completed++;
            else failed++;
          }
          return { completed, failed };
        }),
      });
    })
  );
}

export const inspectionLayer = makeInspectionLayer();
