import { Effect, Layer } from 'effect';
import type { FastifyInstance } from 'fastify';
import { assetAnalysisInputsLayer } from './adapters/analysis-inputs/index.js';
import {
  AnalysisConsumerHealth,
  ConsumerHealth,
  EventsHealth,
  natsAnalysisConsumerLayer,
  natsConsumerLayer,
  natsEventsLayer,
  OperatorNotificationHealth,
  operatorNotificationLayer,
} from './adapters/events/index.js';
import { ImageHealth, imageLayer } from './adapters/image/index.js';
import { MeasurementsHealth, measurementRecordsLayer } from './adapters/measurements/index.js';
import { analysisLayer } from './capabilities/analysis/index.js';
import { AvailabilityProbe, availabilityLayer } from './capabilities/availability/index.js';
import type { Config } from './config.js';
import { extractionLayer } from './capabilities/extraction/index.js';
import { createHttpApp } from './http/index.js';
import { tracingLayer } from './runtime.js';

interface AppOptions {
  readonly logger?: boolean;
  readonly signal?: AbortSignal;
  readonly otelHealthy?: boolean;
  readonly shutdownTimeoutMs?: number;
  readonly operatorRetryDelayMs?: number;
}
const unused = { check: () => Effect.succeed(true) };
function colorExtractorLayer(config: Config, options: AppOptions = {}) {
  const image = imageLayer({
    endpoint: config.s3Endpoint,
    region: config.s3Region,
    accessKeyId: config.s3AccessKeyId,
    secretAccessKey: config.s3SecretAccessKey,
    bucket: config.s3Bucket,
  });
  const eventOptions = {
    url: config.natsUrl,
    stream: config.natsStream,
    serviceName: config.otelServiceName,
    shutdownTimeoutMs: options.shutdownTimeoutMs,
  };
  const events = natsEventsLayer(eventOptions);
  const extraction = extractionLayer.pipe(Layer.provide(Layer.mergeAll(image, events)));
  const consumer = natsConsumerLayer(eventOptions).pipe(
    Layer.provide(Layer.mergeAll(extraction, events))
  );
  const measurements = config.analysis
    ? measurementRecordsLayer({ databaseUrl: config.analysis.databaseUrl })
    : undefined;
  const analysis =
    config.analysis && measurements
      ? Layer.mergeAll(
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
          operatorNotificationLayer({
            ...config.analysis.operatorNotification,
            retryDelayMs: options.operatorRetryDelayMs,
            shutdownTimeoutMs: options.shutdownTimeoutMs,
          })
        ).pipe(Layer.provide(events), Layer.provideMerge(measurements))
      : Layer.mergeAll(
          Layer.succeed(AnalysisConsumerHealth, unused),
          Layer.succeed(OperatorNotificationHealth, unused),
          Layer.succeed(MeasurementsHealth, unused)
        );
  const probe = Layer.effect(
    AvailabilityProbe,
    Effect.gen(function* () {
      const storage = yield* ImageHealth;
      const broker = yield* EventsHealth;
      const database = yield* MeasurementsHealth;
      const workers = [
        yield* ConsumerHealth,
        yield* AnalysisConsumerHealth,
        yield* OperatorNotificationHealth,
      ];
      return AvailabilityProbe.of({
        inspect: () =>
          Effect.all(
            {
              s3: storage.check(),
              nats: broker.check(),
              ...(config.analysis ? { database: database.check() } : {}),
              consumer: Effect.all(workers.map((worker) => worker.check())).pipe(
                Effect.map((checks) => checks.every(Boolean))
              ),
              otel: Effect.succeed(!config.otelEndpoint || options.otelHealthy === true),
            },
            { concurrency: 'unbounded' }
          ),
      });
    })
  ).pipe(Layer.provide(Layer.mergeAll(image, events, consumer, analysis)));
  return availabilityLayer.pipe(Layer.provide(probe), Layer.provideMerge(tracingLayer));
}
export async function createApp(
  config: Config,
  options: AppOptions = {}
): Promise<FastifyInstance> {
  return createHttpApp(
    { nodeEnv: config.nodeEnv, port: config.port },
    colorExtractorLayer(config, options),
    options
  );
}
