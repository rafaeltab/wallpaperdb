import { Context, Effect, Layer } from 'effect';
import { AnalyzeSource } from '../../capabilities/analysis/index.js';
import { ExtractColors, type ExtractionUnavailable } from '../../capabilities/extraction/index.js';
import type { NatsBroker, NatsEventsOptions } from './broker.js';
import { subscribe, type SubscriptionHealth } from './subscription.js';
import { translateAnalysisInput, translateUpload } from './translation.js';

export type ConsumerHealth = SubscriptionHealth;
export const ConsumerHealth = Context.Service<ConsumerHealth>(
  'wallpaperdb.color-extractor.events.ConsumerHealth'
);
export const AnalysisConsumerHealth = Context.Service<SubscriptionHealth>(
  'wallpaperdb.color-extractor.events.AnalysisConsumerHealth'
);
interface Caused {
  readonly occurrence: { readonly source: string; readonly id: string };
  readonly correlationId?: string;
  readonly causationId?: string;
}
const describeOccurrence = (input: Caused) => ({
  'event.source': input.occurrence.source,
  'event.id': input.occurrence.id,
  ...(input.correlationId ? { 'event.correlation_id': input.correlationId } : {}),
  ...(input.causationId ? { 'event.causation_id': input.causationId } : {}),
});

export function natsConsumerLayer(
  options: NatsEventsOptions
): Layer.Layer<ConsumerHealth, ExtractionUnavailable, ExtractColors | NatsBroker> {
  return Layer.effect(
    ConsumerHealth,
    Effect.gen(function* () {
      const extractor = yield* ExtractColors;
      return yield* subscribe(
        {
          stream: options.stream,
          durable: 'color-extractor-wallpaper-uploaded-consumer',
          subject: 'wallpaper.uploaded',
          quarantineType: 'color-extractor.upload',
          translate: (message) => translateUpload(message.data, message.headers),
          describe: (input) => ({
            ...describeOccurrence(input),
            'wallpaper.id': input.wallpaperId,
          }),
          handle: (input) =>
            extractor
              .extract(input)
              .pipe(Effect.map(({ _tag }) => ({ outcome: _tag, measured: _tag === 'Extracted' }))),
        },
        options
      );
    })
  );
}

/** Consumes the first Default of every wallpaper Asset from Asset's own event stream. */
export function natsAnalysisConsumerLayer(options: NatsEventsOptions) {
  return Layer.effect(
    AnalysisConsumerHealth,
    Effect.gen(function* () {
      const analyzer = yield* AnalyzeSource;
      return yield* subscribe(
        {
          stream: options.stream,
          durable: 'color-extractor-analysis-input-consumer',
          subject: 'asset.analysis-input.accepted',
          quarantineType: 'color-extractor.analysis-input',
          translate: (message) => translateAnalysisInput(message.data),
          describe: (input) => ({
            ...describeOccurrence(input),
            'asset.id': input.assetId,
            'source.id': input.sourceId,
          }),
          handle: (input) =>
            analyzer.analyze(input).pipe(
              Effect.map(({ _tag }) => ({
                outcome: _tag,
                measured: _tag === 'Analyzed',
                unavailable: _tag === 'InputUnavailable',
              }))
            ),
        },
        options
      );
    })
  );
}
