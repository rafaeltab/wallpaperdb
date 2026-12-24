import { quarantineRecordMatches, planQuarantine } from '@wallpaperdb/asset-core/quarantine';
import { createHash, randomUUID } from 'node:crypto';
import { Data, Duration, Effect, Schema } from 'effect';
import {
  DiscardPolicy,
  RetentionPolicy,
  StorageType,
  type JsMsg,
  type MsgHdrs,
  type StreamConfig,
} from 'nats';
import { ExtractionUnavailable } from '../../capabilities/extraction/index.js';
import { broker } from './broker-operation.js';
import type { NatsBroker } from './broker.js';

class QuarantineProtocolError extends Data.TaggedError('QuarantineProtocolError')<{
  readonly message: string;
}> {}

export const quarantineStream = 'COLOR_EXTRACTOR_QUARANTINE';
const stream = quarantineStream;
const subject = 'color-extractor.quarantine';
const maxBytes = 1024 * 1024 * 1024;
const day = 24 * 60 * 60 * 1_000_000_000;
const maxAge = 14 * day;
const previousMaxAge = 30 * day;
const notFound = Schema.is(Schema.Struct({ code: Schema.Literal('404') }));

/** NATS reports an unlimited stream age as zero. */
const ageLimit = (nanos: number) => (nanos > 0 ? Duration.nanos(BigInt(nanos)) : Duration.infinity);

/** A longer limit loses nothing, so it only warns. */
const warnAboutLongerRetention = Effect.fnUntraced(function* (config: StreamConfig) {
  const actual = ageLimit(config.max_age);
  const expected = ageLimit(maxAge);
  if (Duration.isGreaterThan(actual, expected))
    yield* Effect.logWarning(
      'Quarantine keeps messages longer than expected; they can contain personal data, so a longer limit should be temporary',
      {
        'quarantine.stream': stream,
        'quarantine.age_limit': Duration.format(actual),
        'quarantine.expected_age_limit': Duration.format(expected),
      }
    );
});

function safeConfiguration(config: StreamConfig) {
  return (
    config.retention === RetentionPolicy.Limits &&
    config.storage === StorageType.File &&
    config.discard === DiscardPolicy.New &&
    config.max_bytes > 0 &&
    config.max_bytes <= maxBytes &&
    !Duration.isLessThan(ageLimit(config.max_age), ageLimit(maxAge)) &&
    (config.max_msgs_per_subject <= 0 || config.discard_new_per_subject === true) &&
    config.subjects.includes(subject)
  );
}

/** Startup lowers the previous age limit to the current one. Any other difference is the operator's to
 * migrate, and is never rewritten. */
export const ensureQuarantine = Effect.fn('colors.quarantine.initialize')(function* (
  service: NatsBroker
) {
  const info = yield* broker('inspect-quarantine', () => service.manager.streams.info(stream)).pipe(
    Effect.catchIf(
      (error) => notFound(error.cause),
      () =>
        broker('create-quarantine', () =>
          service.manager.streams.add({
            name: stream,
            subjects: [subject],
            storage: StorageType.File,
            retention: RetentionPolicy.Limits,
            discard: DiscardPolicy.New,
            max_bytes: maxBytes,
            max_age: maxAge,
          })
        )
    )
  );
  if (!safeConfiguration(info.config))
    return yield* Effect.fail(
      new ExtractionUnavailable({
        operation: 'configure-quarantine',
        cause: new QuarantineProtocolError({
          message: `Quarantine requires file storage, limits retention, discard-new, at most 1 GiB, an age limit of at least ${Duration.format(ageLimit(maxAge))} (found ${Duration.format(ageLimit(info.config.max_age))}), and no per-subject eviction; migrate existing streams explicitly`,
        }),
      })
    ).pipe(
      Effect.tapError((error) =>
        Effect.logError('Quarantine configuration rejected', { cause: error.cause })
      )
    );
  if (info.config.max_age === previousMaxAge)
    yield* broker('shorten-quarantine-retention', () =>
      service.manager.streams.update(stream, { max_age: maxAge })
    );
  else yield* warnAboutLongerRetention(info.config);
});

const publish = Effect.fn('colors.quarantine.store')(function* (
  service: NatsBroker,
  data: Uint8Array,
  value: MsgHdrs
) {
  // A purge removes records but can leave JetStream's deduplication entries intact.
  // Verify duplicate references, including manifests whose repaired chunk sequences changed.
  for (let attempt = 0; attempt < 3; attempt++) {
    const ack = yield* broker('quarantine-upload', () =>
      service.client.publish(subject, data, {
        headers: value,
        msgID: value.get('Nats-Msg-Id'),
        expect: { streamName: stream },
        timeout: 5000,
      })
    );
    if (!ack.duplicate) return ack;
    const stored = yield* broker('verify-quarantine-record', () =>
      service.manager.streams.getMessage(stream, { seq: ack.seq })
    ).pipe(
      Effect.catchIf(
        (error) => notFound(error.cause),
        () => Effect.succeed(undefined)
      )
    );
    if (stored && quarantineRecordMatches({ data, headers: value }, stored)) return ack;
    // This is a replacement storage operation, not a new event occurrence. A fixed-size
    // fresh broker ID fits the measured envelope and avoids following obsolete repair IDs.
    value.set('Nats-Msg-Id', createHash('sha256').update(randomUUID()).digest('hex'));
  }
  return yield* Effect.fail(
    new ExtractionUnavailable({
      operation: 'quarantine-recovery',
      cause: new QuarantineProtocolError({
        message: 'Quarantine references could not be repaired within three publications',
      }),
    })
  ).pipe(
    Effect.tapError((error) =>
      Effect.logError('Quarantine recovery failed', { cause: error.cause })
    )
  );
});

/** Store chunks first and a manifest last; callers acknowledge only after every PubAck. */
export const quarantine = Effect.fn('colors.quarantine.publish')(function* (
  service: NatsBroker,
  message: JsMsg,
  reason: string,
  eventTypePrefix: string
) {
  const info = yield* broker('inspect-quarantine-capacity', () =>
    service.manager.streams.info(stream)
  );
  const brokerLimit = service.connection.info?.max_payload ?? 0;
  const limit =
    info.config.max_msg_size > 0 ? Math.min(brokerLimit, info.config.max_msg_size) : brokerLimit;
  const plan = yield* Effect.try({
    try: () =>
      planQuarantine(
        {
          stream,
          source: 'https://wallpaperdb/color-extractor',
          eventTypePrefix,
        },
        message,
        reason,
        limit
      ),
    catch: (cause) => new ExtractionUnavailable({ operation: 'quarantine-capacity', cause }),
  }).pipe(
    Effect.tapError((error) =>
      Effect.logError('Quarantine capacity rejected', { cause: error.cause })
    )
  );
  const sequences: number[] = [];
  for (const record of plan.records) {
    const ack = yield* publish(service, record.data, record.headers);
    sequences.push(ack.seq);
  }
  if (plan.manifest) {
    const manifest = plan.manifest(sequences);
    yield* publish(service, manifest.data, manifest.headers);
  }
});
