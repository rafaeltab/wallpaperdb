import * as OtelTracer from '@effect/opentelemetry/OtelTracer';
import { context, trace } from '@opentelemetry/api';
import { registerBackfillRoute } from '@wallpaperdb/backfill';
import { Context, Effect, FiberSet, Layer } from 'effect';
import type { FastifyInstance } from 'fastify';
import { AnnouncedCapabilities } from '../capabilities/announcements/index.js';

export interface BackfillOptions {
  readonly backfillServices?: Layer.Layer<AnnouncedCapabilities, unknown>;
  /** Gateway's credential; without it every backfill read is refused. */
  readonly gatewayBackfillServiceToken?: string;
}
interface BackfillExecutionPort {
  run<A, E>(effect: Effect.Effect<A, E, AnnouncedCapabilities>, signal: AbortSignal): Promise<A>;
}
export const BackfillExecution = Context.Service<BackfillExecutionPort>(
  'wallpaperdb.asset.http.BackfillExecution'
);
const backfillExecutionLayer = Layer.effect(
  BackfillExecution,
  Effect.gen(function* () {
    yield* AnnouncedCapabilities;
    const fibers = yield* FiberSet.make();
    const run = yield* FiberSet.runtimePromise(fibers)<AnnouncedCapabilities>();
    return {
      run: <A, E>(effect: Effect.Effect<A, E, AnnouncedCapabilities>, signal: AbortSignal) => {
        const parent = trace.getSpan(context.active())?.spanContext();
        return run(parent ? OtelTracer.withSpanContext(effect, parent) : effect, { signal });
      },
    };
  })
);

export const backfillExecutionOf = ({ backfillServices }: BackfillOptions) =>
  backfillServices
    ? backfillExecutionLayer.pipe(Layer.provide(backfillServices))
    : Layer.succeed(BackfillExecution, {
        run: () => Promise.reject(new Error('Backfill is not configured')),
      });

/** The Assets of Wallpapers only: a Profile picture never belongs in the Catalogue. */
export async function registerWallpaperAssetBackfill(
  app: FastifyInstance,
  options: BackfillOptions,
  execution: () => Promise<BackfillExecutionPort>
) {
  if (!options.backfillServices) return;
  const { run } = await execution();
  registerBackfillRoute(app, {
    collection: 'wallpaper-assets',
    token: options.gatewayBackfillServiceToken,
    read: ({ after, limit, signal }) =>
      run(
        // One Asset too many shows whether another page follows.
        AnnouncedCapabilities.use((announced) =>
          announced.list({ assetType: 'wallpaper', after, limit: limit + 1 })
        ).pipe(
          Effect.map((found) => {
            const page = found.slice(0, limit);
            return {
              entities: page.map(({ snapshot, announcedAt }) => ({
                id: snapshot.assetId,
                revision: snapshot.revision,
                snapshot: { announcedAt, capabilities: snapshot },
              })),
              nextCursor: found.length > limit ? page.at(-1)?.snapshot.assetId : undefined,
            };
          })
        ),
        signal
      ),
  });
}
