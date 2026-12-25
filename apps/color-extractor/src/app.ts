import { Effect, Layer } from 'effect';
import type { FastifyInstance } from 'fastify';
import { assetAnalysisInputsLayer } from './adapters/analysis-inputs/index.js';
import { deletionSweepLayer } from './adapters/deletion-sweep/index.js';
import {
  AnalysisConsumerHealth,
  DeletionConsumerHealth,
  EventsHealth,
  natsAnalysisConsumerLayer,
  natsDeletionConsumerLayer,
  natsEventsLayer,
  OperatorNotificationHealth,
  operatorNotificationLayer,
} from './adapters/events/index.js';
import { imageLayer } from './adapters/image/index.js';
import { MeasurementsHealth, measurementRecordsLayer } from './adapters/measurements/index.js';
import {
  analysisLayer,
  deletedAssetsLayer,
  measuredAssetsLayer,
} from './capabilities/analysis/index.js';
import { AvailabilityProbe, availabilityLayer } from './capabilities/availability/index.js';
import type { Config } from './config.js';
import { createHttpApp } from './http/index.js';
import { tracingLayer } from './runtime.js';

interface AppOptions {
  readonly logger?: boolean;
  readonly signal?: AbortSignal;
  readonly otelHealthy?: boolean;
  readonly shutdownTimeoutMs?: number;
  readonly operatorRetryDelayMs?: number;
}
function colorExtractorLayer(config: Config, options: AppOptions = {}) {
  const image = imageLayer();
  const eventOptions = {
    url: config.natsUrl,
    stream: config.natsStream,
    serviceName: config.otelServiceName,
    shutdownTimeoutMs: options.shutdownTimeoutMs,
  };
  const events = natsEventsLayer(eventOptions);
  const measurements = measurementRecordsLayer({ databaseUrl: config.analysis.databaseUrl });
  const analysis = Layer.mergeAll(
    natsAnalysisConsumerLayer({ ...eventOptions, stream: config.assetStream }).pipe(
      Layer.provide(
        analysisLayer.pipe(
          Layer.provide(
            Layer.mergeAll(
              image,
              measurements,
              assetAnalysisInputsLayer({
                origin: config.analysis.assetServiceUrl,
                token: config.analysis.serviceToken,
              })
            )
          )
        )
      )
    ),
    Layer.merge(
      natsDeletionConsumerLayer({
        ...eventOptions,
        wallpaperStream: config.natsStream,
        assetStream: config.assetStream,
      }),
      deletionSweepLayer
    ).pipe(Layer.provide(deletedAssetsLayer.pipe(Layer.provide(measurements)))),
    operatorNotificationLayer({
      ...config.analysis.operatorNotification,
      retryDelayMs: options.operatorRetryDelayMs,
      shutdownTimeoutMs: options.shutdownTimeoutMs,
    })
  ).pipe(Layer.provide(events), Layer.provideMerge(measurements));
  const probe = Layer.effect(
    AvailabilityProbe,
    Effect.gen(function* () {
      const broker = yield* EventsHealth;
      const database = yield* MeasurementsHealth;
      const workers = [
        yield* AnalysisConsumerHealth,
        yield* DeletionConsumerHealth,
        yield* OperatorNotificationHealth,
      ];
      return AvailabilityProbe.of({
        inspect: () =>
          Effect.all(
            {
              nats: broker.check(),
              database: database.check(),
              consumer: Effect.all(workers.map((worker) => worker.check())).pipe(
                Effect.map((checks) => checks.every(Boolean))
              ),
              otel: Effect.succeed(!config.otelEndpoint || options.otelHealthy === true),
            },
            { concurrency: 'unbounded' }
          ),
      });
    })
  ).pipe(Layer.provide(Layer.mergeAll(events, analysis)));
  const measuredAssets = measuredAssetsLayer.pipe(Layer.provide(measurements));
  return Layer.merge(availabilityLayer.pipe(Layer.provide(probe)), measuredAssets).pipe(
    Layer.provideMerge(tracingLayer)
  );
}
export async function createApp(
  config: Config,
  options: AppOptions = {}
): Promise<FastifyInstance> {
  return createHttpApp(
    {
      nodeEnv: config.nodeEnv,
      port: config.port,
      gatewayBackfillServiceToken: config.gatewayBackfillServiceToken,
    },
    colorExtractorLayer(config, options),
    options
  );
}
