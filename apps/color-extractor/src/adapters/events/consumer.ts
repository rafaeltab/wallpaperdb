import { Context, Effect, Layer } from 'effect';
import { AnalyzeSource } from '../../capabilities/analysis/index.js';
import type { NatsEventsOptions } from './broker.js';
import { subscribe, type SubscriptionHealth } from './subscription.js';
import { translateAnalysisInput } from './translation.js';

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
          translate: (message) => translateAnalysisInput(message.data, message.headers),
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
