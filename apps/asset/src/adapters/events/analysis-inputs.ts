import {
  ASSET_ANALYSIS_INPUT_ACCEPTED_SUBJECT,
  AssetAnalysisInputAcceptedCloudEventSchema,
} from '@wallpaperdb/events/schemas';
import { Context, Effect, Layer } from 'effect';
import { headers } from 'nats';
import {
  AnalysisInputOutbox,
  type AnalysisInputNotice,
} from '../../capabilities/analysis-inputs/index.js';
import { observeWorkflow } from '../telemetry/index.js';
import { broker, BrokerFailure, NatsBroker, type NatsEventsOptions } from './broker.js';
import { outboxWorker, type OutboxWorkerHealth } from './outbox-worker.js';

export const AnalysisInputPublisherHealth = Context.Service<OutboxWorkerHealth>(
  'wallpaperdb.asset.events.AnalysisInputPublisherHealth'
);
const source = 'https://wallpaperdb/asset';

const publish = Effect.fn('asset.events.publish-analysis-input')(function* (
  service: NatsBroker,
  stream: string,
  notice: AnalysisInputNotice
) {
  const { analysisInputId, assetId, sourceId, purpose, context } = notice;
  const event = AssetAnalysisInputAcceptedCloudEventSchema.safeParse({
    specversion: '1.0',
    source,
    id: analysisInputId,
    type: ASSET_ANALYSIS_INPUT_ACCEPTED_SUBJECT,
    time: notice.acceptedAt,
    datacontenttype: 'application/json',
    correlationid: context.correlationId,
    causationid: context.occurrence.id,
    causationsource: context.occurrence.source,
    traceparent: context.traceparent,
    tracestate: context.tracestate,
    data: { assetId, sourceId, purpose, analysisInputId },
  });
  if (!event.success)
    return yield* new BrokerFailure({ operation: 'encode-analysis-input', cause: event.error });
  const metadata = headers();
  metadata.set('content-type', 'application/cloudevents+json');
  if (context.traceparent) metadata.set('traceparent', context.traceparent);
  if (context.tracestate) metadata.set('tracestate', context.tracestate);
  yield* broker('publish-analysis-input', () =>
    service.client.publish(ASSET_ANALYSIS_INPUT_ACCEPTED_SUBJECT, JSON.stringify(event.data), {
      headers: metadata,
      msgID: JSON.stringify([source, analysisInputId]),
      expect: { streamName: stream },
      timeout: 5000,
    })
  );
});
const describe = (notice: AnalysisInputNotice) => ({
  'event.id': notice.analysisInputId,
  'event.source': source,
  'event.type': ASSET_ANALYSIS_INPUT_ACCEPTED_SUBJECT,
  'event.causation_id': notice.context.occurrence.id,
  'event.causation_source': notice.context.occurrence.source,
  'asset.id': notice.assetId,
  'source.id': notice.sourceId,
  ...(notice.context.correlationId ? { 'event.correlation_id': notice.context.correlationId } : {}),
});

/** Offers each committed first Default to its analysis until the broker confirms storage. */
export function analysisInputPublisherLayer(
  options: Pick<NatsEventsOptions, 'stream' | 'outboxPollMs' | 'shutdownTimeoutMs'>
) {
  return Layer.effect(
    AnalysisInputPublisherHealth,
    Effect.gen(function* () {
      const service = yield* NatsBroker;
      const outbox = yield* AnalysisInputOutbox;
      return yield* outboxWorker(service, options, {
        pending: () => outbox.pending(16),
        publish: (notice) =>
          observeWorkflow(
            'asset.events.publish',
            notice.context,
            describe(notice),
            publish(service, options.stream, notice).pipe(Effect.as('published'))
          ).pipe(Effect.andThen(() => outbox.published(notice.analysisInputId))),
        describe,
      });
    })
  );
}
