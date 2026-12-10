import { planQuarantine, decodeQuarantineReplay } from '@wallpaperdb/asset-core/quarantine';
import { uploadEnvelopeConformance } from '@wallpaperdb/test-utils/event-contracts';
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  NatsTesterBuilder,
} from '@wallpaperdb/test-utils';
import { Deferred, Effect, Layer, ManagedRuntime, Schema } from 'effect';
import { headers } from 'nats';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { NatsBroker, natsEventsLayer } from '../../src/adapters/events/index.js';
import { ConsumerHealth, natsConsumerLayer } from '../../src/adapters/events/index.js';
import {
  GenerateVariants,
  VariantEvents,
  GenerationUnavailable,
  type GenerationInput,
} from '../../src/capabilities/generation/index.js';
import { drivingAdapterIntegrationTests } from '../helpers/tags.js';
const decodeManifest = Schema.decodeUnknownSync(
  Schema.Struct({
    quarantineId: Schema.String,
    chunkCount: Schema.Number,
    chunkSize: Schema.Number,
    totalBytes: Schema.Number,
    sha256: Schema.String,
    sequences: Schema.Array(Schema.Number),
  })
);
const Tester = createDefaultTesterBuilder()
  .with(DockerTesterBuilder)
  .with(NatsTesterBuilder)
  .build();
const tester = new Tester().withNats((n) => n.withJetstream()).withStream('WALLPAPER');
beforeAll(() => tester.setup());
afterAll(() => tester.destroy());
afterEach(async () => {
  await tester.nats.purgeAllStreams();
  const manager = await (await tester.nats.getConnection()).jetstreamManager();
  await manager.streams.purge('VARIANT_GENERATOR_QUARANTINE');
  await manager.consumers.delete('WALLPAPER', 'variant-generator-wallpaper-uploaded-consumer');
});
function upload(id: string, fileType: 'image' | 'video' = 'image') {
  return {
    eventId: id,
    eventType: 'wallpaper.uploaded',
    timestamp: '2026-09-24T10:00:00.000Z',
    wallpaper: {
      id: 'wp',
      userId: 'user',
      fileType,
      mimeType: 'image/png',
      fileSizeBytes: 20,
      width: 2,
      height: 2,
      aspectRatio: 1,
      storageBucket: 'wallpapers',
      storageKey: 'wp.png',
      originalFilename: 'wp.png',
      uploadedAt: '2026-09-24T10:00:00.000Z',
    },
  };
}
it(
  'translates broker input, acknowledges successful and skipped generation, and closes idle workers',
  drivingAdapterIntegrationTests,
  async () => {
    const calls: GenerationInput[] = [];
    const options = {
      url: tester.nats.config.endpoints.fromHost,
      stream: 'WALLPAPER',
      serviceName: 'consumer-contract',
      retryDelayMs: 10,
      shutdownTimeoutMs: 200,
    };
    const runtime = ManagedRuntime.make(
      natsConsumerLayer(options).pipe(
        Layer.provide(natsEventsLayer(options)),
        Layer.provide(
          Layer.succeed(GenerateVariants, {
            generate: (input) =>
              Effect.sync(() => {
                calls.push(input);
                return input.fileType === 'video'
                  ? { _tag: 'Skipped', reason: 'not_image' }
                  : { _tag: 'Generated', variants: [] };
              }),
          })
        )
      )
    );
    try {
      expect(await runtime.runPromise(Effect.flatMap(ConsumerHealth, (h) => h.check()))).toBe(true);
      const js = await tester.nats.getJsClient();
      await js.publish('wallpaper.uploaded', JSON.stringify(upload('image')));
      await js.publish('wallpaper.uploaded', JSON.stringify(upload('video', 'video')));
      await expect.poll(() => calls.length).toBe(2);
      expect(calls[0]?.storage).toEqual({ bucket: 'wallpapers', key: 'wp.png' });
      const manager = await (await tester.nats.getConnection()).jetstreamManager();
      await expect
        .poll(
          async () =>
            (
              await manager.consumers.info(
                'WALLPAPER',
                'variant-generator-wallpaper-uploaded-consumer'
              )
            ).num_ack_pending
        )
        .toBe(0);
    } finally {
      await runtime.dispose();
    }
  }
);
it(
  'quarantines invalid input and exhausted failures after exactly three delayed attempts',
  drivingAdapterIntegrationTests,
  async () => {
    const attempts: number[] = [];
    const options = {
      url: tester.nats.config.endpoints.fromHost,
      stream: 'WALLPAPER',
      serviceName: 'consumer-contract',
      retryDelayMs: 30,
    };
    const runtime = ManagedRuntime.make(
      natsConsumerLayer(options).pipe(
        Layer.provide(natsEventsLayer(options)),
        Layer.provide(
          Layer.succeed(GenerateVariants, {
            generate: () =>
              Effect.suspend(() => {
                attempts.push(Date.now());
                return Effect.fail(
                  new GenerationUnavailable({ operation: 'controlled', cause: 'offline' })
                );
              }),
          })
        )
      )
    );
    try {
      await runtime.runPromise(ConsumerHealth);
      const js = await tester.nats.getJsClient();
      await js.publish('wallpaper.uploaded', JSON.stringify(upload('failed')));
      await js.publish('wallpaper.uploaded', 'invalid json');
      const manager = await (await tester.nats.getConnection()).jetstreamManager();
      await expect
        .poll(
          async () => (await manager.streams.info('VARIANT_GENERATOR_QUARANTINE')).state.messages,
          {
            timeout: 5000,
          }
        )
        .toBe(2);
      expect(attempts).toHaveLength(3);
      expect((attempts[1] ?? 0) - (attempts[0] ?? 0)).toBeGreaterThanOrEqual(25);
      expect((attempts[2] ?? 0) - (attempts[1] ?? 0)).toBeGreaterThanOrEqual(50);
      const original = await manager.streams.getMessage('VARIANT_GENERATOR_QUARANTINE', {
        last_by_subj: 'variant-generator.quarantine',
      });
      expect(original.header.get('ce-specversion')).toBe('1.0');
      await expect
        .poll(
          async () =>
            (
              await manager.consumers.info(
                'WALLPAPER',
                'variant-generator-wallpaper-uploaded-consumer'
              )
            ).num_ack_pending
        )
        .toBe(0);
    } finally {
      await runtime.dispose();
    }
  }
);

it(
  'keeps exhausted input pending until quarantine accepts it without processing a fourth time',
  drivingAdapterIntegrationTests,
  async () => {
    let attempts = 0;
    const options = {
      url: tester.nats.config.endpoints.fromHost,
      stream: 'WALLPAPER',
      serviceName: 'consumer-contract',
      retryDelayMs: 10,
    };
    const runtime = ManagedRuntime.make(
      natsConsumerLayer(options).pipe(
        Layer.provide(natsEventsLayer(options)),
        Layer.provide(
          Layer.succeed(GenerateVariants, {
            generate: () =>
              Effect.suspend(() => {
                attempts++;
                return Effect.fail(
                  new GenerationUnavailable({ operation: 'controlled', cause: 'offline' })
                );
              }),
          })
        )
      )
    );
    try {
      await runtime.runPromise(ConsumerHealth);
      const js = await tester.nats.getJsClient();
      const manager = await (await tester.nats.getConnection()).jetstreamManager();
      await manager.streams.update('VARIANT_GENERATOR_QUARANTINE', { max_msgs: 1 });
      await js.publish('variant-generator.quarantine', 'full');
      await js.publish('wallpaper.uploaded', JSON.stringify(upload('retry-quarantine')));
      await expect
        .poll(
          async () =>
            (
              await manager.consumers.info(
                'WALLPAPER',
                'variant-generator-wallpaper-uploaded-consumer'
              )
            ).delivered.consumer_seq,
          { timeout: 5000 }
        )
        .toBeGreaterThanOrEqual(4);
      expect(attempts).toBe(3);
      expect(
        (await manager.consumers.info('WALLPAPER', 'variant-generator-wallpaper-uploaded-consumer'))
          .num_ack_pending
      ).toBe(1);
      await manager.streams.purge('VARIANT_GENERATOR_QUARANTINE');
      await expect
        .poll(
          async () =>
            (
              await manager.consumers.info(
                'WALLPAPER',
                'variant-generator-wallpaper-uploaded-consumer'
              )
            ).num_ack_pending,
          { timeout: 5000 }
        )
        .toBe(0);
      expect(attempts).toBe(3);
      const stored = await manager.streams.getMessage('VARIANT_GENERATOR_QUARANTINE', {
        last_by_subj: 'variant-generator.quarantine',
      });
      expect(stored.json()).toEqual(upload('retry-quarantine'));
      expect(stored.header.get('ce-reason')).toBe('Exhausted');
      await manager.streams.update('VARIANT_GENERATOR_QUARANTINE', { max_msgs: -1 });
    } finally {
      await runtime.dispose();
    }
  }
);
it(
  'finishes in-flight generation and acknowledges before graceful shutdown closes its broker',
  drivingAdapterIntegrationTests,
  async () => {
    const release = Effect.runSync(Deferred.make<void>());
    let started = false;
    let completed = false;
    let interrupted = false;
    let shutdownFinished = false;
    const options = {
      url: tester.nats.config.endpoints.fromHost,
      stream: 'WALLPAPER',
      serviceName: 'graceful-shutdown-contract',
      shutdownTimeoutMs: 2000,
    };
    const events = natsEventsLayer(options);
    const generator = Layer.effect(
      GenerateVariants,
      Effect.gen(function* () {
        const publisher = yield* VariantEvents;
        return GenerateVariants.of({
          generate: (input) =>
            Effect.gen(function* () {
              started = true;
              yield* Deferred.await(release);
              const variant = {
                target: { width: 1, height: 1 },
                wallpaperId: input.wallpaperId,
                width: 1,
                height: 1,
                aspectRatio: 1,
                format: 'image/png' as const,
                fileSizeBytes: 10,
                storageBucket: 'wallpapers',
                storageKey: 'wp/variant_1x1.png',
                createdAt: new Date(input.timestamp),
              };
              yield* publisher.publish({ input, variant });
              completed = true;
              return { _tag: 'Generated' as const, variants: [variant] };
            }).pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  interrupted = true;
                })
              )
            ),
        });
      })
    ).pipe(Layer.provide(events));
    const runtime = ManagedRuntime.make(
      natsConsumerLayer(options).pipe(Layer.provideMerge(Layer.mergeAll(events, generator)))
    );
    try {
      const health = await runtime.runPromise(ConsumerHealth);
      const broker = await runtime.runPromise(NatsBroker);
      const manager = await (await tester.nats.getConnection()).jetstreamManager();
      await (await tester.nats.getJsClient()).publish(
        'wallpaper.uploaded',
        JSON.stringify(upload('graceful-shutdown'))
      );
      await expect.poll(() => started).toBe(true);
      const shutdown = runtime.dispose().then(() => {
        shutdownFinished = true;
      });
      // Health becoming false marks the consumer's shutdown finalizer, rather than a guessed delay.
      await expect.poll(() => Effect.runPromise(health.check())).toBe(false);
      expect(shutdownFinished).toBe(false);
      expect(completed).toBe(false);
      expect(interrupted).toBe(false);
      expect(broker.connection.isClosed()).toBe(false);
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await shutdown;
      expect(completed).toBe(true);
      expect(interrupted).toBe(false);
      expect(broker.connection.isClosed()).toBe(true);
      const stored = await manager.streams.getMessage('WALLPAPER', {
        last_by_subj: 'wallpaper.variant.uploaded',
      });
      expect(stored.json()).toMatchObject({ variant: { wallpaperId: 'wp', width: 1, height: 1 } });
      const consumer = await manager.consumers.info(
        'WALLPAPER',
        'variant-generator-wallpaper-uploaded-consumer'
      );
      expect(consumer.num_ack_pending).toBe(0);
      expect(consumer.ack_floor.consumer_seq).toBe(1);
    } finally {
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await runtime.dispose();
    }
  }
);

it(
  'interrupts unfinished generation at the shutdown bound and leaves input retryable',
  drivingAdapterIntegrationTests,
  async () => {
    let started = false;
    let interrupted = false;
    const options = {
      url: tester.nats.config.endpoints.fromHost,
      stream: 'WALLPAPER',
      serviceName: 'consumer-contract',
      retryDelayMs: 10,
      shutdownTimeoutMs: 30,
    };
    const runtime = ManagedRuntime.make(
      natsConsumerLayer(options).pipe(
        Layer.provide(natsEventsLayer(options)),
        Layer.provide(
          Layer.succeed(GenerateVariants, {
            generate: () =>
              Effect.sync(() => {
                started = true;
              }).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    interrupted = true;
                  })
                )
              ),
          })
        )
      )
    );
    try {
      await runtime.runPromise(ConsumerHealth);
      await (await tester.nats.getJsClient()).publish(
        'wallpaper.uploaded',
        JSON.stringify(upload('shutdown'))
      );
      await expect.poll(() => started).toBe(true);
      const before = Date.now();
      await runtime.dispose();
      expect(Date.now() - before).toBeLessThan(1500);
      expect(interrupted).toBe(true);
      const manager = await (await tester.nats.getConnection()).jetstreamManager();
      expect(
        (await manager.consumers.info('WALLPAPER', 'variant-generator-wallpaper-uploaded-consumer'))
          .num_ack_pending
      ).toBe(1);
    } finally {
      await runtime.dispose();
    }
  }
);
it(
  'quarantines malformed 64 KiB payloads byte for byte without invoking generation',
  drivingAdapterIntegrationTests,
  async () => {
    const calls: GenerationInput[] = [];
    const options = {
      url: tester.nats.config.endpoints.fromHost,
      stream: 'WALLPAPER',
      serviceName: 'consumer-contract',
      retryDelayMs: 10,
    };
    const runtime = ManagedRuntime.make(
      natsConsumerLayer(options).pipe(
        Layer.provide(natsEventsLayer(options)),
        Layer.provide(
          Layer.succeed(GenerateVariants, {
            generate: (input) =>
              Effect.sync(() => {
                calls.push(input);
              }).pipe(Effect.andThen(Effect.die('Invalid input must not cross the driving port'))),
          })
        )
      )
    );
    try {
      await runtime.runPromise(ConsumerHealth);
      const payload = new Uint8Array(64 * 1024).fill(255);
      await (await tester.nats.getJsClient()).publish('wallpaper.uploaded', payload);
      const manager = await (await tester.nats.getConnection()).jetstreamManager();
      await expect
        .poll(
          async () => (await manager.streams.info('VARIANT_GENERATOR_QUARANTINE')).state.messages
        )
        .toBe(1);
      const message = await manager.streams.getMessage('VARIANT_GENERATOR_QUARANTINE', {
        last_by_subj: 'variant-generator.quarantine',
      });
      expect(message.data).toEqual(payload);
      expect(calls).toHaveLength(0);
      expect(message.header.get('ce-reason')).toBe('Invalid');
    } finally {
      await runtime.dispose();
    }
  }
);

it(
  'translates canonical CloudEvents and retries technical failures without acknowledging incomplete work',
  drivingAdapterIntegrationTests,
  async () => {
    const calls: GenerationInput[] = [];
    const options = {
      url: tester.nats.config.endpoints.fromHost,
      stream: 'WALLPAPER',
      serviceName: 'consumer-contract',
      retryDelayMs: 100,
    };
    const runtime = ManagedRuntime.make(
      natsConsumerLayer(options).pipe(
        Layer.provide(natsEventsLayer(options)),
        Layer.provide(
          Layer.succeed(GenerateVariants, {
            generate: (input) =>
              Effect.suspend(() => {
                calls.push(input);
                return calls.length === 1
                  ? Effect.fail(
                      new GenerationUnavailable({
                        operation: 'publish-variant',
                        cause: 'unavailable',
                      })
                    )
                  : Effect.succeed({ _tag: 'Generated', variants: [] });
              }),
          })
        )
      )
    );
    try {
      await runtime.runPromise(ConsumerHealth);
      const event = {
        specversion: '1.0',
        source: 'https://wallpaperdb/ingestor',
        id: 'canonical',
        type: 'wallpaper.uploaded',
        time: '2026-09-24T10:00:00.000Z',
        datacontenttype: 'application/json',
        correlationid: 'workflow',
        causationid: 'command',
        data: { wallpaper: upload('canonical').wallpaper },
      };
      await (await tester.nats.getJsClient()).publish('wallpaper.uploaded', JSON.stringify(event));
      await expect.poll(() => calls.length).toBe(2);
      expect(calls[0]).toMatchObject({
        occurrence: { source: event.source, id: event.id },
        correlationId: 'workflow',
        causationId: 'command',
        width: 2,
        height: 2,
        mimeType: 'image/png',
      });
      expect(calls[1]).toEqual(calls[0]);
      const manager = await (await tester.nats.getConnection()).jetstreamManager();
      await expect
        .poll(
          async () =>
            (
              await manager.consumers.info(
                'WALLPAPER',
                'variant-generator-wallpaper-uploaded-consumer'
              )
            ).num_ack_pending
        )
        .toBe(0);
      expect((await manager.streams.info('VARIANT_GENERATOR_QUARANTINE')).state.messages).toBe(0);
    } finally {
      await runtime.dispose();
    }
  }
);

it(
  'durably quarantines an invalid body at the broker payload limit without losing bytes',
  drivingAdapterIntegrationTests,
  async () => {
    const options = {
      url: tester.nats.config.endpoints.fromHost,
      stream: 'WALLPAPER',
      serviceName: 'quarantine-limit-contract',
      retryDelayMs: 10,
    };
    const runtime = ManagedRuntime.make(
      natsConsumerLayer(options).pipe(
        Layer.provide(natsEventsLayer(options)),
        Layer.provide(
          Layer.succeed(GenerateVariants, {
            generate: () => Effect.die('Invalid input must not cross the driving port'),
          })
        )
      )
    );
    try {
      await runtime.runPromise(ConsumerHealth);
      const connection = await tester.nats.getConnection();
      const limit = connection.info?.max_payload;
      if (!limit) throw new Error('Broker did not advertise its payload limit');
      const payload = new Uint8Array(limit).fill(255);
      const manager = await connection.jetstreamManager();
      await (await tester.nats.getJsClient()).publish('wallpaper.uploaded', payload);
      await expect
        .poll(
          async () =>
            (
              await manager.consumers.info(
                'WALLPAPER',
                'variant-generator-wallpaper-uploaded-consumer'
              )
            ).ack_floor.consumer_seq,
          { timeout: 3000 }
        )
        .toBe(1);
      const info = await manager.streams.info('VARIANT_GENERATOR_QUARANTINE');
      const manifestMessage = await manager.streams.getMessage('VARIANT_GENERATOR_QUARANTINE', {
        last_by_subj: 'variant-generator.quarantine',
      });
      const manifest = decodeManifest(manifestMessage.json());
      expect(manifestMessage.header.get('ce-type')).toBe(
        'variant-generator.upload.quarantine-manifest'
      );
      const chunks: Uint8Array[] = [];
      for (let sequence = info.state.first_seq; sequence < info.state.last_seq; sequence++) {
        const chunk = await manager.streams.getMessage('VARIANT_GENERATOR_QUARANTINE', {
          seq: sequence,
        });
        expect(chunk.header.get('ce-quarantineid')).toBe(manifest.quarantineId);
        expect(chunk.header.get('ce-chunkindex')).toBe(String(chunks.length));
        chunks.push(chunk.data);
      }
      expect(chunks).toHaveLength(manifest.chunkCount);
      expect(Buffer.concat(chunks)).toEqual(Buffer.from(payload));
    } finally {
      await runtime.dispose();
    }
  }
);

it.each([false, true])(
  'resumes a rejected chunk handoff after capacity recovery (purge partial records: %s)',
  drivingAdapterIntegrationTests,
  async (purgePartial) => {
    let attempts = 0;
    const options = {
      url: tester.nats.config.endpoints.fromHost,
      stream: 'WALLPAPER',
      serviceName: 'quarantine-partial-contract',
      retryDelayMs: 20,
    };
    const runtime = ManagedRuntime.make(
      natsConsumerLayer(options).pipe(
        Layer.provide(natsEventsLayer(options)),
        Layer.provide(
          Layer.succeed(GenerateVariants, {
            generate: () =>
              Effect.suspend(() => {
                attempts++;
                return Effect.fail(
                  new GenerationUnavailable({ operation: 'controlled', cause: 'offline' })
                );
              }),
          })
        )
      )
    );
    const manager = await (await tester.nats.getConnection()).jetstreamManager();
    try {
      await runtime.runPromise(ConsumerHealth);
      await manager.streams.update('VARIANT_GENERATOR_QUARANTINE', {
        max_msg_size: 2048,
        max_msgs: 1,
      });
      const event = upload('partial-quarantine');
      event.wallpaper.originalFilename = 'x'.repeat(8192);
      const payload = new TextEncoder().encode(JSON.stringify(event));
      await (await tester.nats.getJsClient()).publish('wallpaper.uploaded', payload);
      await expect
        .poll(
          async () =>
            (
              await manager.consumers.info(
                'WALLPAPER',
                'variant-generator-wallpaper-uploaded-consumer'
              )
            ).delivered.consumer_seq,
          { timeout: 5000 }
        )
        .toBeGreaterThanOrEqual(4);
      expect(attempts).toBe(3);
      expect((await manager.streams.info('VARIANT_GENERATOR_QUARANTINE')).state.messages).toBe(1);
      expect(
        (await manager.consumers.info('WALLPAPER', 'variant-generator-wallpaper-uploaded-consumer'))
          .num_ack_pending
      ).toBe(1);
      if (purgePartial) await manager.streams.purge('VARIANT_GENERATOR_QUARANTINE');
      await manager.streams.update('VARIANT_GENERATOR_QUARANTINE', { max_msgs: -1 });
      await expect
        .poll(
          async () =>
            (
              await manager.consumers.info(
                'WALLPAPER',
                'variant-generator-wallpaper-uploaded-consumer'
              )
            ).num_ack_pending,
          { timeout: 5000 }
        )
        .toBe(0);
      expect(attempts).toBe(3);
      const manifest = decodeManifest(
        (
          await manager.streams.getMessage('VARIANT_GENERATOR_QUARANTINE', {
            last_by_subj: 'variant-generator.quarantine',
          })
        ).json()
      );
      const chunks = await Promise.all(
        manifest.sequences.map(
          async (seq: number) =>
            (await manager.streams.getMessage('VARIANT_GENERATOR_QUARANTINE', { seq })).data
        )
      );
      expect(Buffer.concat(chunks)).toEqual(Buffer.from(payload));
      expect((await manager.streams.info('VARIANT_GENERATOR_QUARANTINE')).state.messages).toBe(
        manifest.chunkCount + 1
      );
    } finally {
      await runtime.dispose();
      await manager.streams.update('VARIANT_GENERATOR_QUARANTINE', {
        max_msg_size: -1,
        max_msgs: -1,
      });
    }
  }
);

it.each([{ max_bytes: -1 }, { max_age: 300 * 1_000_000_000 }, { max_msgs_per_subject: 1 }])(
  'refuses incompatible quarantine policy %j without overwriting it',
  drivingAdapterIntegrationTests,
  async (override) => {
    const options = {
      url: tester.nats.config.endpoints.fromHost,
      stream: 'WALLPAPER',
      serviceName: 'quarantine-config-contract',
    };
    const makeRuntime = () =>
      ManagedRuntime.make(
        natsConsumerLayer(options).pipe(
          Layer.provide(natsEventsLayer(options)),
          Layer.provide(Layer.succeed(GenerateVariants, { generate: () => Effect.die('no input') }))
        )
      );
    const initial = makeRuntime();
    const manager = await (await tester.nats.getConnection()).jetstreamManager();
    await initial.runPromise(ConsumerHealth);
    await initial.dispose();
    const config = (await manager.streams.info('VARIANT_GENERATOR_QUARANTINE')).config;
    expect(config).toMatchObject({
      retention: 'limits',
      storage: 'file',
      discard: 'new',
      max_bytes: 1024 * 1024 * 1024,
      max_age: 30 * 24 * 60 * 60 * 1_000_000_000,
    });
    await manager.streams.update('VARIANT_GENERATOR_QUARANTINE', override);
    const incompatible = makeRuntime();
    try {
      await expect(incompatible.runPromise(ConsumerHealth)).rejects.toMatchObject({
        _tag: 'GenerationUnavailable',
        operation: 'configure-quarantine',
      });
      expect((await manager.streams.info('VARIANT_GENERATOR_QUARANTINE')).config).toMatchObject(
        override
      );
    } finally {
      await incompatible.dispose();
      await manager.streams.update('VARIANT_GENERATOR_QUARANTINE', {
        max_bytes: 1024 * 1024 * 1024,
        max_age: 30 * 24 * 60 * 60 * 1_000_000_000,
        max_msgs_per_subject: -1,
      });
    }
  }
);

it.each([128, 1024])(
  'keeps input pending when a %i-byte limit cannot hold its durable envelope',
  drivingAdapterIntegrationTests,
  async (maxMessageSize) => {
    const options = {
      url: tester.nats.config.endpoints.fromHost,
      stream: 'WALLPAPER',
      serviceName: 'quarantine-envelope-contract',
      retryDelayMs: 20,
    };
    const runtime = ManagedRuntime.make(
      natsConsumerLayer(options).pipe(
        Layer.provide(natsEventsLayer(options)),
        Layer.provide(
          Layer.succeed(GenerateVariants, {
            generate: () => Effect.die('invalid input must never generate'),
          })
        )
      )
    );
    const manager = await (await tester.nats.getConnection()).jetstreamManager();
    try {
      await runtime.runPromise(ConsumerHealth);
      await manager.streams.update('VARIANT_GENERATOR_QUARANTINE', {
        max_msg_size: maxMessageSize,
      });
      await (await tester.nats.getJsClient()).publish(
        'wallpaper.uploaded',
        new Uint8Array(64 * 1024).fill(255)
      );
      await expect
        .poll(
          async () =>
            (
              await manager.consumers.info(
                'WALLPAPER',
                'variant-generator-wallpaper-uploaded-consumer'
              )
            ).delivered.consumer_seq
        )
        .toBeGreaterThanOrEqual(2);
      expect((await manager.streams.info('VARIANT_GENERATOR_QUARANTINE')).state.messages).toBe(0);
      expect(
        (await manager.consumers.info('WALLPAPER', 'variant-generator-wallpaper-uploaded-consumer'))
          .num_ack_pending
      ).toBe(1);
      await manager.streams.update('VARIANT_GENERATOR_QUARANTINE', { max_msg_size: -1 });
      await expect
        .poll(
          async () =>
            (
              await manager.consumers.info(
                'WALLPAPER',
                'variant-generator-wallpaper-uploaded-consumer'
              )
            ).num_ack_pending
        )
        .toBe(0);
    } finally {
      await runtime.dispose();
      await manager.streams.update('VARIANT_GENERATOR_QUARANTINE', { max_msg_size: -1 });
    }
  }
);

it.each(['single', 'manifest', 'chunk'] as const)(
  'repairs deleted %s records even while their publication IDs remain deduplicated',
  drivingAdapterIntegrationTests,
  async (deletedRecord) => {
    const options = {
      url: tester.nats.config.endpoints.fromHost,
      stream: 'WALLPAPER',
      serviceName: 'quarantine-repair-contract',
    };
    const makeRuntime = () =>
      ManagedRuntime.make(
        natsConsumerLayer(options).pipe(
          Layer.provide(natsEventsLayer(options)),
          Layer.provide(
            Layer.succeed(GenerateVariants, {
              generate: () => Effect.die('Invalid input must not generate'),
            })
          )
        )
      );
    const manager = await (await tester.nats.getConnection()).jetstreamManager();
    const stream = 'VARIANT_GENERATOR_QUARANTINE';
    const durable = 'variant-generator-wallpaper-uploaded-consumer';
    const first = makeRuntime();
    const replay = makeRuntime();
    try {
      await first.runPromise(ConsumerHealth);
      await manager.streams.update(stream, {
        max_msg_size: deletedRecord === 'single' ? -1 : 2048,
      });
      const payload = new Uint8Array(deletedRecord === 'single' ? 32 : 8192).fill(255);
      await (await tester.nats.getJsClient()).publish('wallpaper.uploaded', payload);
      await expect
        .poll(
          async () => (await manager.consumers.info('WALLPAPER', durable)).ack_floor.consumer_seq
        )
        .toBe(1);
      await first.dispose();
      const stored = await manager.streams.getMessage(stream, {
        last_by_subj: 'variant-generator.quarantine',
      });
      if (deletedRecord === 'single') await manager.streams.purge(stream);
      else {
        const manifest = decodeManifest(stored.json());
        const sequence = deletedRecord === 'manifest' ? stored.seq : manifest.sequences[0];
        if (sequence === undefined) throw new Error('Expected a chunk sequence');
        await manager.streams.deleteMessage(stream, sequence);
      }
      // Recreate the durable consumer to replay the retained input with its original identity.
      await manager.consumers.delete('WALLPAPER', durable);
      await replay.runPromise(ConsumerHealth);
      await expect
        .poll(
          async () => (await manager.consumers.info('WALLPAPER', durable)).ack_floor.consumer_seq
        )
        .toBe(1);
      const repaired = await manager.streams.getMessage(stream, {
        last_by_subj: 'variant-generator.quarantine',
      });
      expect(repaired.header.get('ce-id')).toBe(stored.header.get('ce-id'));
      if (deletedRecord === 'single') expect(repaired.data).toEqual(payload);
      else {
        const manifest = decodeManifest(repaired.json());
        const chunks = await Promise.all(
          manifest.sequences.map(
            async (seq) => (await manager.streams.getMessage(stream, { seq })).data
          )
        );
        expect(Buffer.concat(chunks)).toEqual(Buffer.from(payload));
      }
    } finally {
      await first.dispose();
      await replay.dispose();
      await manager.streams.update(stream, { max_msg_size: -1 });
    }
  }
);

it(
  'preserves binary occurrence metadata through quarantine and successful operator replay',
  drivingAdapterIntegrationTests,
  async () => {
    const calls: GenerationInput[] = [];
    let unavailable = true;
    const options = {
      url: tester.nats.config.endpoints.fromHost,
      stream: 'WALLPAPER',
      serviceName: 'binary-replay-contract',
      retryDelayMs: 10,
    };
    const runtime = ManagedRuntime.make(
      natsConsumerLayer(options).pipe(
        Layer.provide(natsEventsLayer(options)),
        Layer.provide(
          Layer.succeed(GenerateVariants, {
            generate: (input) =>
              Effect.suspend(() => {
                calls.push(input);
                return unavailable
                  ? Effect.fail(
                      new GenerationUnavailable({ operation: 'controlled', cause: 'offline' })
                    )
                  : Effect.succeed({ _tag: 'Generated' as const, variants: [] });
              }),
          })
        )
      )
    );
    try {
      await runtime.runPromise(ConsumerHealth);
      const event = upload('binary-replay');
      const metadata = headers();
      const originalHeaders = {
        specversion: '1.0',
        source: 'https://wallpaperdb/ingestor',
        id: event.eventId,
        type: event.eventType,
        time: event.timestamp,
        correlationid: 'upload-flow',
        causationid: 'upload-command',
      };
      for (const [key, value] of Object.entries(originalHeaders)) metadata.set(`ce-${key}`, value);
      const js = await tester.nats.getJsClient();
      const bytes = new TextEncoder().encode(JSON.stringify(event));
      await js.publish('wallpaper.uploaded', bytes, { headers: metadata });
      const manager = await (await tester.nats.getConnection()).jetstreamManager();
      await expect
        .poll(
          async () => (await manager.streams.info('VARIANT_GENERATOR_QUARANTINE')).state.messages
        )
        .toBe(1);
      const stored = await manager.streams.getMessage('VARIANT_GENERATOR_QUARANTINE', {
        last_by_subj: 'variant-generator.quarantine',
      });
      expect(calls).toHaveLength(3);
      expect(calls[0]).toMatchObject({
        occurrence: { source: originalHeaders.source, id: event.eventId },
        correlationId: 'upload-flow',
      });
      expect(stored.data).toEqual(bytes);
      const replayHeaders = headers();
      for (const [key, value] of Object.entries(originalHeaders)) {
        expect(stored.header.get(`original-ce-${key}`)).toBe(value);
        replayHeaders.set(`ce-${key}`, stored.header.get(`original-ce-${key}`));
      }
      unavailable = false;
      await js.publish('wallpaper.uploaded', stored.data, { headers: replayHeaders });
      await expect.poll(() => calls.length).toBe(4);
      expect(calls[3]).toEqual(calls[0]);
      await expect
        .poll(
          async () =>
            (
              await manager.consumers.info(
                'WALLPAPER',
                'variant-generator-wallpaper-uploaded-consumer'
              )
            ).num_ack_pending
        )
        .toBe(0);
    } finally {
      await runtime.dispose();
    }
  }
);

it.each(['single', 'chunked'])(
  'preserves repeated CloudEvent values through %s quarantine and replay',
  drivingAdapterIntegrationTests,
  async (mode) => {
    const fixture = uploadEnvelopeConformance().find(
      (entry) => entry.name === 'repeated binary source'
    );
    if (!fixture?.metadata) throw new Error('Missing shared ambiguous-envelope fixture');
    fixture.metadata.set('ce-customextension', 'retained-extension');
    const originalHeaders = fixture.metadata;
    const options = {
      url: tester.nats.config.endpoints.fromHost,
      stream: 'WALLPAPER',
      serviceName: 'repeated-header-replay',
    };
    let calls = 0;
    const runtime = ManagedRuntime.make(
      natsConsumerLayer(options).pipe(
        Layer.provide(natsEventsLayer(options)),
        Layer.provide(
          Layer.succeed(GenerateVariants, {
            generate: () =>
              Effect.sync(() => {
                calls++;
                throw new Error('Ambiguous input reached capability');
              }),
          })
        )
      )
    );
    const manager = await (await tester.nats.getConnection()).jetstreamManager();
    try {
      await runtime.runPromise(ConsumerHealth);
      if (mode === 'chunked')
        await manager.streams.update('VARIANT_GENERATOR_QUARANTINE', { max_msg_size: 4096 });
      let payload =
        mode === 'single'
          ? fixture.payload
          : new TextEncoder().encode(
              JSON.stringify({
                ...JSON.parse(new TextDecoder().decode(fixture.payload)),
                padding: 'x'.repeat(16000),
              })
            );
      const originalBytes = payload;
      let metadata = originalHeaders;
      for (let replay = 0; replay < 2; replay++) {
        const ack = await (await tester.nats.getJsClient()).publish('wallpaper.uploaded', payload, {
          headers: metadata,
        });
        await expect
          .poll(
            async () =>
              (
                await manager.consumers.info(
                  'WALLPAPER',
                  'variant-generator-wallpaper-uploaded-consumer'
                )
              ).ack_floor.stream_seq
          )
          .toBe(ack.seq);
        const stored = await manager.streams.getMessage('VARIANT_GENERATOR_QUARANTINE', {
          last_by_subj: 'variant-generator.quarantine',
        });
        const chunks =
          mode === 'single'
            ? []
            : await Promise.all(
                decodeManifest(stored.json()).sequences.map(
                  async (seq) =>
                    (await manager.streams.getMessage('VARIANT_GENERATOR_QUARANTINE', { seq })).data
                )
              );
        const restored = decodeQuarantineReplay(
          { data: stored.data, headers: stored.header },
          chunks
        );
        for (const key of originalHeaders.keys())
          expect(restored.headers.values(key)).toEqual(originalHeaders.values(key));
        payload = restored.data;
        expect(Buffer.from(payload)).toEqual(Buffer.from(originalBytes));
        metadata = restored.headers;
        expect(calls).toBe(0);
      }
    } finally {
      await runtime.dispose();
      await manager.streams.update('VARIANT_GENERATOR_QUARANTINE', { max_msg_size: -1 });
    }
  }
);

it(
  'repairs a deduplicated legacy quarantine receipt that lost repeated headers',
  drivingAdapterIntegrationTests,
  async () => {
    const fixture = uploadEnvelopeConformance().find(
      (entry) => entry.name === 'repeated binary source'
    );
    if (!fixture?.metadata) throw new Error('Missing shared ambiguous-envelope fixture');
    const options = {
      url: tester.nats.config.endpoints.fromHost,
      stream: 'WALLPAPER',
      serviceName: 'quarantine-header-upgrade',
    };
    const makeRuntime = () =>
      ManagedRuntime.make(
        natsConsumerLayer(options).pipe(
          Layer.provide(natsEventsLayer(options)),
          Layer.provide(
            Layer.succeed(GenerateVariants, {
              generate: () => Effect.die('Ambiguous input reached capability'),
            })
          )
        )
      );
    const initialize = makeRuntime();
    const replay = makeRuntime();
    const manager = await (await tester.nats.getConnection()).jetstreamManager();
    const js = await tester.nats.getJsClient();
    try {
      await initialize.runPromise(ConsumerHealth);
      await initialize.dispose();
      const inputAck = await js.publish('wallpaper.uploaded', fixture.payload, {
        headers: fixture.metadata,
      });
      const consumer = await js.consumers.get(
        'WALLPAPER',
        'variant-generator-wallpaper-uploaded-consumer'
      );
      const message = await consumer.next({ expires: 1000 });
      if (!message) throw new Error('Missing original delivery');
      const legacy = planQuarantine(
        {
          stream: 'VARIANT_GENERATOR_QUARANTINE',
          source: 'https://wallpaperdb/variant-generator',
          eventTypePrefix: 'variant-generator.upload',
        },
        message,
        'Invalid',
        100000
      ).records[0];
      if (!legacy) throw new Error('Missing single record');
      legacy.headers.set('original-ce-source', fixture.metadata.get('ce-source'));
      const legacyAck = await js.publish('variant-generator.quarantine', legacy.data, {
        headers: legacy.headers,
        msgID: legacy.headers.get('Nats-Msg-Id'),
        expect: { streamName: 'VARIANT_GENERATOR_QUARANTINE' },
      });
      message.nak();
      await replay.runPromise(ConsumerHealth);
      await expect
        .poll(
          async () =>
            (
              await manager.consumers.info(
                'WALLPAPER',
                'variant-generator-wallpaper-uploaded-consumer'
              )
            ).ack_floor.stream_seq
        )
        .toBe(inputAck.seq);
      const repaired = await manager.streams.getMessage('VARIANT_GENERATOR_QUARANTINE', {
        last_by_subj: 'variant-generator.quarantine',
      });
      expect(repaired.seq).toBeGreaterThan(legacyAck.seq);
      expect(repaired.header.get('ce-id')).toBe(legacy.headers.get('ce-id'));
      expect(repaired.header.values('original-ce-source')).toEqual(
        fixture.metadata.values('ce-source')
      );
      expect(repaired.data).toEqual(fixture.payload);
    } finally {
      await initialize.dispose();
      await replay.dispose();
    }
  }
);

it(
  'durably quarantines an accepted input whose original headers nearly fill the broker header limit',
  drivingAdapterIntegrationTests,
  async () => {
    const fixture = uploadEnvelopeConformance().find(
      (entry) => entry.name === 'repeated binary source'
    );
    if (!fixture?.metadata) throw new Error('Missing ambiguous-envelope fixture');
    const metadata = fixture.metadata;
    const connection = await tester.nats.getConnection();
    const limit = Math.min(connection.info?.max_payload ?? 0, 64 * 1024);
    if (!limit) throw new Error('Missing broker limit');
    metadata.set('ce-customextension', '');
    const remaining =
      limit - fixture.payload.byteLength - Buffer.byteLength(metadata.toString()) - 1;
    metadata.set('ce-customextension', 'x'.repeat(remaining));
    const options = {
      url: tester.nats.config.endpoints.fromHost,
      stream: 'WALLPAPER',
      serviceName: 'header-budget-contract',
    };
    const runtime = ManagedRuntime.make(
      natsConsumerLayer(options).pipe(
        Layer.provide(natsEventsLayer(options)),
        Layer.provide(
          Layer.succeed(GenerateVariants, {
            generate: () => Effect.die('Ambiguous input reached capability'),
          })
        )
      )
    );
    try {
      await runtime.runPromise(ConsumerHealth);
      const ack = await connection
        .jetstream()
        .publish('wallpaper.uploaded', fixture.payload, { headers: metadata });
      const manager = await connection.jetstreamManager();
      await expect
        .poll(
          async () =>
            (
              await manager.consumers.info(
                'WALLPAPER',
                'variant-generator-wallpaper-uploaded-consumer'
              )
            ).ack_floor.stream_seq,
          { timeout: 5000 }
        )
        .toBe(ack.seq);
      const stored = await manager.streams.getMessage('VARIANT_GENERATOR_QUARANTINE', {
        last_by_subj: 'variant-generator.quarantine',
      });
      expect(stored.json()).toMatchObject({ encoding: 'original-message-v1' });
      expect(stored.header.get('ce-id')).toContain(':original-message-v1:');
      const manifest = decodeManifest(stored.json());
      const chunks = await Promise.all(
        manifest.sequences.map(
          async (seq) =>
            (await manager.streams.getMessage('VARIANT_GENERATOR_QUARANTINE', { seq })).data
        )
      );
      const replay = decodeQuarantineReplay({ data: stored.data, headers: stored.header }, chunks);
      expect(Buffer.from(replay.data)).toEqual(Buffer.from(fixture.payload));
      for (const key of metadata.keys())
        expect(replay.headers.values(key)).toEqual(metadata.values(key));
    } finally {
      await runtime.dispose();
    }
  }
);
