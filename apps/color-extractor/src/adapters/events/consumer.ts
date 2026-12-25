import { Context, Effect, Layer } from 'effect';
import { ASSET_CAPABILITIES_SUBJECT, WALLPAPER_DELETED_SUBJECT } from '@wallpaperdb/events/schemas';
import { AnalyzeSource, DeletedAssets } from '../../capabilities/analysis/index.js';
import type { NatsEventsOptions } from './broker.js';
import { subscribe, type Subscription, type SubscriptionHealth } from './subscription.js';
import {
  type AssetNotice,
  translateAnalysisInput,
  translateCapabilities,
  translateWallpaperDeletion,
} from './translation.js';

export const AnalysisConsumerHealth = Context.Service<SubscriptionHealth>(
  'wallpaperdb.color-extractor.events.AnalysisConsumerHealth'
);
export const DeletionConsumerHealth = Context.Service<SubscriptionHealth>(
  'wallpaperdb.color-extractor.events.DeletionConsumerHealth'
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

/** With at most 30 seconds between attempts, a deletion waits about a day for the database. */
const deletionAttempts = 2880;

/** Wallpaper announces deleted Wallpapers. Asset announces every ended Asset, which includes those
 * whose Wallpaper was never published. The two arrive in any order, or only one does. */
export function natsDeletionConsumerLayer(
  options: Omit<NatsEventsOptions, 'stream'> & {
    readonly wallpaperStream: string;
    readonly assetStream: string;
  }
) {
  return Layer.effect(
    DeletionConsumerHealth,
    Effect.gen(function* () {
      const assets = yield* DeletedAssets;
      const consume = (
        source: Pick<
          Subscription<AssetNotice>,
          'stream' | 'subject' | 'durable' | 'quarantineType' | 'translate'
        >
      ) =>
        subscribe(
          {
            ...source,
            attempts: deletionAttempts,
            describe: (input) => ({ ...describeOccurrence(input), 'asset.id': input.assetId }),
            handle: ({ assetId, ended }) =>
              ended
                ? assets
                    .forget([assetId])
                    .pipe(Effect.as({ outcome: 'Forgotten', measured: false }))
                : Effect.succeed({ outcome: 'Skipped', measured: false }),
          },
          { ...options, stream: source.stream }
        );
      const consumers = [
        yield* consume({
          stream: options.wallpaperStream,
          subject: WALLPAPER_DELETED_SUBJECT,
          durable: 'color-extractor-wallpaper-deleted-consumer',
          quarantineType: 'color-extractor.wallpaper-deletion',
          translate: (message) => translateWallpaperDeletion(message.data),
        }),
        yield* consume({
          stream: options.assetStream,
          subject: ASSET_CAPABILITIES_SUBJECT,
          durable: 'color-extractor-asset-capabilities-consumer',
          quarantineType: 'color-extractor.asset-end',
          translate: (message) => translateCapabilities(message.data),
        }),
      ];
      return {
        check: () =>
          Effect.all(consumers.map((consumer) => consumer.check())).pipe(
            Effect.map((checks) => checks.every(Boolean))
          ),
      };
    })
  );
}
