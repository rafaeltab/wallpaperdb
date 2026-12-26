import type { IncomingHttpHeaders } from 'node:http';
import * as OtelTracer from '@effect/opentelemetry/OtelTracer';
import { context, propagation, trace } from '@opentelemetry/api';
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
  run<A, E>(
    effect: Effect.Effect<A, E, AnnouncedCapabilities>,
    headers: IncomingHttpHeaders,
    signal: AbortSignal
  ): Promise<A>;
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
      run: <A, E>(
        effect: Effect.Effect<A, E, AnnouncedCapabilities>,
        headers: IncomingHttpHeaders,
        signal: AbortSignal
      ) => {
        const active = context.active();
        const parent = (
          trace.getSpan(active) ?? trace.getSpan(propagation.extract(active, headers))
        )?.spanContext();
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

/** Every type of Asset, like the events: Gateway also reads the capabilities of Profile pictures. */
export async function registerCapabilitiesBackfill(
  app: FastifyInstance,
  options: BackfillOptions,
  execution: () => Promise<BackfillExecutionPort>
) {
  if (!options.backfillServices) return;
  const { run } = await execution();
  registerBackfillRoute(app, {
    collection: 'asset-capabilities',
    token: options.gatewayBackfillServiceToken,
    read: ({ after, limit, headers, signal }) =>
      run(
        AnnouncedCapabilities.use((announced) => announced.list({ after, limit: limit + 1 })).pipe(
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
        headers,
        signal
      ),
  });
}
