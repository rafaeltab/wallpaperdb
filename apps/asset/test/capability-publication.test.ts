import { readFile } from 'node:fs/promises';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { decodeQuarantineReplay, planQuarantine } from '@wallpaperdb/asset-core/quarantine';
import {
  ASSET_CAPABILITIES_MAX_BYTES,
  AssetCapabilitiesCloudEventSchema,
} from '@wallpaperdb/events/schemas';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { connect, type ConnectionOptions, type NatsConnection } from 'nats';
import type { Pool } from 'pg';
import { GenericContainer, Wait } from 'testcontainers';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { announcementPostgresLayer } from '../src/adapters/announcements/index.js';
import { renderBrokerConfiguration, provisionAssetBroker } from '../src/adapters/commands/index.js';
import {
  CapabilityPublisherHealth,
  capabilityPublisherLayer,
  natsEventsLayer,
} from '../src/adapters/events/index.js';
import { parseAuthority } from '../src/authority.js';
import {
  AnnouncementFailure,
  AnnouncementOutbox,
  type AnnouncementOutboxPort,
  type CapabilityAnnouncement,
} from '../src/capabilities/announcements/index.js';
import { announcementContext, announcingAssets } from './fixtures/announcements.js';
import { activateAs, authorityFixture } from './fixtures/authority.js';
import { migrateAsset, openPool } from './helpers/postgres.js';
import { drivenAdapterIntegrationTests, serviceCompositionTests } from './helpers/tags.js';

const authority = parseAuthority(authorityFixture());
const subject = 'asset.capabilities';
let postgres: Awaited<ReturnType<PostgreSqlContainer['start']>>;
let broker: Awaited<ReturnType<GenericContainer['start']>>;
let pool: Pool;
let closePool: (() => Promise<void>) | undefined;
let assets: Awaited<ReturnType<typeof announcingAssets>>;
let url: string;
let legacy: NatsConnection;
const releases: Array<() => Promise<unknown>> = [];

async function client(options: ConnectionOptions = {}) {
  const connection = await connect({ servers: url, reconnect: false, ...options });
  releases.push(() => connection.close());
  return connection;
}
beforeAll(async () => {
  [postgres, broker] = await Promise.all([
    new PostgreSqlContainer('postgres:16-alpine').start(),
    new GenericContainer('nats:2.10-alpine')
      .withCopyContentToContainer([
        { content: renderBrokerConfiguration(authority), target: '/etc/nats/asset.conf' },
      ])
      .withCommand(['-c', '/etc/nats/asset.conf'])
      .withExposedPorts(4222)
      .withWaitStrategy(Wait.forLogMessage('Server is ready'))
      .start(),
  ]);
  url = `nats://${broker.getHost()}:${broker.getMappedPort(4222)}`;
  ({ pool, close: closePool } = openPool(postgres.getConnectionUri()));
  await migrateAsset(pool);
  await activateAs(postgres, 'revision-1');
  assets = await announcingAssets(pool, postgres.getConnectionUri());
  legacy = await connect({ servers: url });
}, 60000);
afterAll(async () => {
  await legacy?.close();
  await assets?.close();
  await closePool?.();
  await Promise.all([postgres?.stop(), broker?.stop()]);
});
/** The stream with the subjects and size limit that deployments configure. */
async function configuredStream() {
  const script = await readFile('../../infra/nats/init/setup-streams.sh', 'utf8');
  const subjects = /ensure_stream "ASSET" "([^"]+)"/.exec(script)?.[1];
  const limit = /--max-msg-size=(\d+)/.exec(script)?.[1];
  if (!subjects || !limit) throw new Error('Expected the configured ASSET stream');
  return { name: 'ASSET', subjects: subjects.split(','), max_msg_size: Number(limit) };
}
let stream: Awaited<ReturnType<typeof configuredStream>>;
beforeEach(async () => {
  await pool.query('DELETE FROM capability_announcements');
  stream = await configuredStream();
  await (await legacy.jetstreamManager()).streams.add(stream);
});
afterEach(async () => {
  for (const release of releases.splice(0).reverse()) await release();
  await (await legacy.jetstreamManager()).streams.delete('ASSET');
});

/** Starts a publisher, which resolves its first batch before it reports health. */
async function publish(
  outbox: Layer.Layer<AnnouncementOutbox> = announcementPostgresLayer({
    databaseUrl: postgres.getConnectionUri(),
  }),
  outboxPollMs = 10
) {
  const options = { url, stream: 'ASSET', serviceName: 'capability-test', outboxPollMs };
  const runtime = ManagedRuntime.make(
    capabilityPublisherLayer(options).pipe(
      Layer.provide(Layer.merge(natsEventsLayer(options), outbox))
    )
  );
  releases.push(() => runtime.dispose());
  const health = await runtime.runPromise(CapabilityPublisherHealth);
  return { healthy: () => runtime.runPromise(health.check()) };
}
const messages = async () => {
  const manager = await legacy.jetstreamManager();
  const { state } = await manager.streams.info('ASSET');
  const stored = [];
  for (let seq = state.first_seq; state.messages > 0 && seq <= state.last_seq; seq++)
    stored.push(await manager.streams.getMessage('ASSET', { seq }));
  return stored;
};
/** An outbox holding one announcement, with the given faults. */
function held(
  announcement: CapabilityAnnouncement,
  faults: Partial<AnnouncementOutboxPort> = {}
): Layer.Layer<AnnouncementOutbox> {
  return Layer.succeed(AnnouncementOutbox, {
    pending: () => Effect.succeed([announcement]),
    published: () => Effect.void,
    quarantine: () => Effect.die('unexpected quarantine'),
    pendingAlerts: () => Effect.succeed([]),
    alerted: () => Effect.void,
    recover: () => Effect.succeed(false),
    ...faults,
  });
}
const announcement: CapabilityAnnouncement = {
  id: 'capabilities_test',
  applicationId: 'wallpaper',
  announcedAt: '2026-12-25T10:00:00.000Z',
  context: announcementContext,
  snapshot: {
    assetId: 'asset_test',
    revision: '4',
    terminal: true,
    nativeCoverage: [],
    limits: [],
    capabilities: [],
  },
};

it(
  'publishes an Asset’s whole life in order for any later replay, without private facts',
  serviceCompositionTests,
  async () => {
    const id = await assets.create();
    const sourceId = await assets.sources.accept(id, 'private bytes', { operation: 'add' }, '0');
    await assets.inspect();
    await assets.delete(id);
    const announced = await assets.announced(id);
    const { healthy } = await publish();
    await expect.poll(healthy).toBe(true);
    await expect.poll(() => assets.pending(id)).toEqual([]);
    const { rows: stored } = await pool.query('SELECT * FROM immutable_sources WHERE id = $1', [
      sourceId,
    ]);
    const replayed = await messages();
    const events = replayed.map((message) =>
      AssetCapabilitiesCloudEventSchema.parse(message.json())
    );
    expect(events.map(({ data }) => data)).toEqual(announced);
    expect(events.map(({ data }) => data.terminal)).toEqual([false, false, true]);
    expect(new Set(events.map((event) => event.id)).size).toBe(3);
    expect(events.at(-1)).toMatchObject({
      correlationid: announcementContext.correlationId,
      causationid: announcementContext.occurrence.id,
      causationsource: announcementContext.occurrence.source,
      traceparent: announcementContext.traceparent,
      tracestate: announcementContext.tracestate,
    });
    expect(replayed.at(-1)?.header.get('traceparent')).toBe(announcementContext.traceparent);
    for (const message of replayed) {
      const wire = message.string() + message.header.toString();
      for (const secret of [sourceId, 'clerk', '"owner"', stored[0].layout, stored[0].facts.digest])
        expect(wire).not.toContain(secret);
      expect(wire).not.toMatch(
        /owner|sourceId|defaultSource|candidate|bucket|storage|layout|materialized|status|attempt|failure/i
      );
    }
  }
);

it(
  'lets only the unprotected event account publish or read capabilities',
  drivenAdapterIntegrationTests,
  async () => {
    for (const application of Object.values(authority.applications)) {
      const operator = await client({
        user: application.operatorUser,
        pass: authority.broker.operator.password,
      });
      await provisionAssetBroker(operator, authority, application.id);
      const [credential] = application.credentials;
      for (const [user, pass, inboxPrefix] of [
        [credential?.user, credential?.password, application.inboxPrefix],
        [application.serviceUser, authority.broker.service.password, '_ASSET_INBOX.service'],
      ]) {
        const connection = await client({ user, pass, inboxPrefix });
        await expect(
          connection.jetstream().publish(subject, '{}', { timeout: 500 })
        ).rejects.toMatchObject({ code: 'PERMISSIONS_VIOLATION' });
        const denied = new Promise<unknown>((resolve) => {
          connection.subscribe(subject, { timeout: 1000, callback: (error) => resolve(error) });
        });
        expect(await denied).toMatchObject({ code: 'PERMISSIONS_VIOLATION' });
      }
    }
    expect(await messages()).toEqual([]);
    await publish(held(announcement));
    await expect.poll(async () => (await messages()).length).toBe(1);
  }
);

it(
  'repeats the identical event after a publication it could not record',
  drivenAdapterIntegrationTests,
  async () => {
    const manager = await legacy.jetstreamManager();
    // Past the broker's deduplication, so every attempt is visible.
    await manager.streams.update('ASSET', { duplicate_window: 100_000_000 });
    let recorded = false;
    const { healthy } = await publish(
      held(announcement, {
        pending: () => Effect.succeed(recorded ? [] : [announcement]),
        published: () =>
          Effect.suspend(() => {
            if (recorded) return Effect.void;
            return Effect.fail(new AnnouncementFailure({ operation: 'published', cause: 'crash' }));
          }),
      })
    );
    await expect.poll(async () => (await messages()).length, { timeout: 5000 }).toBeGreaterThan(1);
    expect(await healthy()).toBe(false);
    recorded = true;
    await expect.poll(healthy).toBe(true);
    const attempts = await messages();
    expect(new Set(attempts.map((message) => message.string())).size).toBe(1);
    expect(new Set(attempts.map((message) => message.header.get('Nats-Msg-Id')))).toEqual(
      new Set(['["https://wallpaperdb/asset","capabilities_test"]'])
    );
  }
);

it(
  'keeps an announcement pending through an outage and publishes it afterwards',
  serviceCompositionTests,
  async () => {
    const manager = await legacy.jetstreamManager();
    await manager.streams.update('ASSET', { subjects: ['asset.analysis-input.>'] });
    const id = await assets.create();
    await assets.delete(id);
    const [pending] = await assets.pending(id);
    const { healthy } = await publish();
    await expect.poll(healthy).toBe(false);
    expect(await assets.pending(id)).toEqual([pending]);
    await manager.streams.update('ASSET', { subjects: stream.subjects });
    await expect.poll(healthy, { timeout: 10000 }).toBe(true);
    expect((await messages()).map((message) => message.json<{ id: string }>().id)).toEqual([
      pending?.id,
    ]);
  }
);

it(
  'publishes despite trace values that no message header can hold',
  drivenAdapterIntegrationTests,
  async () => {
    const tracestate = 'vendor=value\r\nInjected: header';
    await publish(held({ ...announcement, context: { ...announcementContext, tracestate } }));
    await expect.poll(async () => (await messages()).length).toBe(1);
    const [message] = await messages();
    expect(message?.json()).toMatchObject({ tracestate });
    expect(message?.header.has('tracestate')).toBe(false);
    expect(message?.header.has('Injected')).toBe(false);
  }
);

it(
  'fits the largest snapshot through the stream, a quarantine and its replay',
  drivenAdapterIntegrationTests,
  async () => {
    const recorded = JSON.parse(
      await readFile('./test/fixtures/largest-capabilities.json', 'utf8')
    );
    const {
      id,
      time,
      data: snapshot,
      correlationid,
      causationid,
      causationsource,
    } = recorded.event;
    const { traceparent, tracestate } = recorded.event;
    await publish(
      held({
        id,
        applicationId: 'wallpaper',
        announcedAt: time,
        snapshot,
        context: {
          occurrence: { id: causationid, source: causationsource },
          correlationId: correlationid,
          traceparent,
          tracestate,
        },
      })
    );
    await expect.poll(async () => (await messages()).length).toBe(1);
    const [message] = await messages();
    if (!message) throw new Error('Expected the largest message');
    expect(message.json()).toEqual(recorded.event);
    expect(message.data.byteLength + Buffer.byteLength(message.header.toString())).toBe(
      recorded.bytes
    );
    const manager = await legacy.jetstreamManager();
    await manager.streams.add({
      name: 'CONSUMER_QUARANTINE',
      subjects: ['consumer.quarantine'],
      max_msg_size: 256 * 1024,
    });
    try {
      const plan = planQuarantine(
        {
          stream: 'CONSUMER_QUARANTINE',
          source: 'https://wallpaperdb/consumer',
          eventTypePrefix: 'consumer.capabilities',
        },
        {
          subject,
          data: message.data,
          headers: message.header,
          info: {
            domain: '',
            account_hash: '',
            stream: 'ASSET',
            consumer: 'consumer',
            streamSequence: message.seq,
            timestampNanos: Date.now() * 1_000_000,
          },
        },
        'invalid',
        256 * 1024
      );
      expect(plan.records).toHaveLength(1);
      const [record] = plan.records;
      if (!record) throw new Error('Expected one quarantine record');
      const { seq } = await legacy
        .jetstream()
        .publish('consumer.quarantine', record.data, { headers: record.headers });
      const kept = await manager.streams.getMessage('CONSUMER_QUARANTINE', { seq });
      const replay = decodeQuarantineReplay({ data: kept.data, headers: kept.header });
      await legacy.jetstream().publish(subject, replay.data, { headers: replay.headers });
      const [first, second] = await messages();
      expect(second?.string()).toBe(first?.string());
      AssetCapabilitiesCloudEventSchema.parse(second?.json());
    } finally {
      await manager.streams.delete('CONSUMER_QUARANTINE');
    }
    await expect(
      legacy.jetstream().publish(subject, new Uint8Array(ASSET_CAPABILITIES_MAX_BYTES + 1))
    ).rejects.toMatchObject({ api_error: { err_code: 10054 } });
  }
);

it(
  'publishes a long queue without pausing between full batches',
  drivenAdapterIntegrationTests,
  async () => {
    const queue = Array.from({ length: 40 }, (_, index) => ({
      ...announcement,
      id: `capabilities_${index}`,
    }));
    const outbox = held(announcement, {
      pending: (limit) => Effect.sync(() => queue.slice(0, limit)),
      published: (id) =>
        Effect.sync(() => {
          queue.splice(
            queue.findIndex((queued) => queued.id === id),
            1
          );
        }),
    });
    await publish(outbox, 60000);
    await expect.poll(async () => (await messages()).length, { timeout: 5000 }).toBe(40);
  }
);
