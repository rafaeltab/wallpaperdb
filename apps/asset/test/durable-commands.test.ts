import { once } from 'node:events';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GenericContainer, Wait } from 'testcontainers';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { connect, type NatsConnection } from 'nats';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { parseAuthority } from '../src/authority.js';
import { activateLifecycle, lifecyclePostgresLayer } from '../src/adapters/lifecycle/index.js';
import {
  renderBrokerConfiguration,
  provisionAssetBroker,
  protectedCommandsLayer,
  ProtectedCommandHealth,
  encodeAssetResult,
  recoverQuarantine,
  operatorWebhookLayer,
  OperatorNotificationHealth,
} from '../src/adapters/commands/index.js';
import {
  Lifecycle,
  LifecycleStore,
  ResultOutbox,
  lifecycleLayer,
} from '../src/capabilities/lifecycle/index.js';
import { authorityFixture } from './fixtures/authority.js';
import { runOperator } from '../scripts/operator.js';
import { serviceCompositionTests } from './helpers/tags.js';

function deleteAuthority() {
  const raw = authorityFixture();
  raw.applications.user.allowedOperations.push('delete');
  raw.applications.wallpaper.allowedOperations.push('delete');
  return raw;
}
const authority = parseAuthority(deleteAuthority());
let postgres: Awaited<ReturnType<PostgreSqlContainer['start']>>;
let broker: Awaited<ReturnType<GenericContainer['start']>>;
let pool: Pool;
let url: string;
let operator: NatsConnection;
let application: NatsConnection;
let runtime: ReturnType<typeof start>;
function start() {
  const persistence = lifecyclePostgresLayer({
    databaseUrl: postgres.getConnectionUri(),
    revision: authority.identity,
    ...authority.delivery,
    leaseMs: 1000,
  });
  const lifecycle = lifecycleLayer({
    assetTypes: authority.assetTypes,
    revision: authority.identity,
    applications: authority.applications,
  }).pipe(Layer.provide(persistence));
  return ManagedRuntime.make(
    protectedCommandsLayer({
      url,
      credential: authority.broker.service,
      applications: authority.applications,
      maxAckPending: authority.broker.maxAckPending,
      ...authority.delivery,
    }).pipe(Layer.provideMerge(lifecycle), Layer.provide(persistence))
  );
}
beforeAll(async () => {
  postgres = await new PostgreSqlContainer('postgres:16-alpine').start();
  pool = new Pool({ connectionString: postgres.getConnectionUri() });
  await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
  await Effect.runPromise(activateLifecycle(postgres.getConnectionUri(), authority.identity));
  broker = await new GenericContainer('nats:2.10-alpine')
    .withCopyContentToContainer([
      { content: renderBrokerConfiguration(authority), target: '/etc/nats/asset.conf' },
    ])
    .withCommand(['-c', '/etc/nats/asset.conf'])
    .withExposedPorts(4222)
    .withWaitStrategy(Wait.forLogMessage('Server is ready'))
    .start();
  url = `nats://${broker.getHost()}:${broker.getMappedPort(4222)}`;
  operator = await connect({
    servers: url,
    ...{ user: 'asset-operator_user', pass: authority.broker.operator.password },
  });
  await provisionAssetBroker(operator, authority, 'user');
  const wallpaperOperator = await connect({
    servers: url,
    user: 'asset-operator_wallpaper',
    pass: authority.broker.operator.password,
  });
  await provisionAssetBroker(wallpaperOperator, authority, 'wallpaper');
  await wallpaperOperator.close();
  application = await connect({
    servers: url,
    user: 'user-1',
    pass: 'user-secret',
    inboxPrefix: '_ASSET_INBOX.user',
  });
  runtime = start();
  await runtime.runPromise(ProtectedCommandHealth);
});

it(
  'runs trusted bootstrap and the application creation CLI against real adapters',
  serviceCompositionTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'asset-cli-'));
    const path = join(directory, 'authority.json');
    const previous = process.env.DATABASE_URL;
    process.env.DATABASE_URL = postgres.getConnectionUri();
    await writeFile(path, JSON.stringify(deleteAuthority()), { mode: 0o600 });
    try {
      expect(
        await runOperator(['bootstrap', '--url', url, '--authority-file', path])
      ).toMatchObject({
        outcome: 'initialized',
        configuration: authority.identity,
      });
      const result = await runOperator([
        'create',
        '--url',
        url,
        '--authority-file',
        path,
        '--application',
        'user',
        '--command-id',
        'cli-create-1',
        '--owner-subject',
        'cli-owner',
        '--asset-type',
        'picture',
      ]);
      expect(result).toMatchObject({
        commandId: 'cli-create-1',
        applicationReference: '',
        outcome: 'created',
        assetId: expect.stringMatching(/^asset_/),
      });
      expect(
        await runOperator([
          'quarantine',
          '--url',
          url,
          '--authority-file',
          path,
          '--application',
          'user',
        ])
      ).toEqual({ records: [] });
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
      await rm(directory, { recursive: true, force: true });
    }
  }
);
afterAll(async () => {
  await runtime?.dispose();
  await application?.close();
  await operator?.close();
  await pool?.end();
  await broker?.stop();
  await postgres?.stop();
});
it(
  'creates durably over protected NATS, returns its assigned empty Asset, and returns the original result after restart/replay',
  serviceCompositionTests,
  async () => {
    const results = await application.jetstream().consumers.get('ASSET_RESULTS', 'results_user');
    const event = {
      specversion: '1.0',
      id: 'create-occurrence-1',
      source: 'https://spoof.example/wallpaper',
      type: 'asset.command.create',
      time: '2026-10-22T00:00:00.000Z',
      datacontenttype: 'application/json',
      data: {
        commandId: 'create-one',
        applicationReference: '',
        assetType: 'picture',
        ownerSubject: 'owner-1',
      },
    };
    await application.jetstream().publish('asset.commands.user.create', JSON.stringify(event));
    const response = await results.next({ expires: 10000 });
    expect(response).not.toBeNull();
    const created = response?.json<{
      id: string;
      data: { commandId: string; assetId: string; outcome: string };
    }>();
    expect(created?.data).toMatchObject({
      commandId: 'create-one',
      applicationReference: '',
      outcome: 'created',
    });
    expect(created?.data.assetId).toMatch(/^asset_/);
    response?.ack();
    const assetId = created?.data.assetId ?? '';
    expect(
      await runtime.runPromise(
        Lifecycle.use((service) =>
          service.inspect({ namespace: 'clerk-test', subject: 'owner-1' }, assetId)
        )
      )
    ).toMatchObject({ kind: 'found', asset: { assetId, sources: [], sourceSetRevision: '0' } });
    await runtime.dispose();
    runtime = start();
    await runtime.runPromise(ProtectedCommandHealth);
    await application
      .jetstream()
      .publish(
        'asset.commands.user.create',
        JSON.stringify({ ...event, id: 'replay-occurrence-2' })
      );
    const replay = await results.next({ expires: 10000 });
    expect(replay?.json<{ data: unknown }>().data).toEqual(created?.data);
    expect(replay?.json<{ id: string }>().id).not.toBe(created?.id);
    replay?.ack();
    await application.jetstream().publish(
      'asset.commands.user.create',
      JSON.stringify({
        ...event,
        id: 'conflict-occurrence-3',
        data: { ...event.data, ownerSubject: 'attacker' },
      })
    );
    const conflict = await results.next({ expires: 10000 });
    expect(conflict?.json<{ data: unknown }>().data).toMatchObject({
      outcome: 'rejected',
      reason: 'idempotency-conflict',
      assetId: null,
    });
    conflict?.ack();
  }
);

it(
  'accepts deletion only on the original application channel and cannot revive it through command replay',
  serviceCompositionTests,
  async () => {
    const other = await connect({
      servers: url,
      user: 'wallpaper-1',
      pass: 'wallpaper-secret',
      inboxPrefix: '_ASSET_INBOX.wallpaper',
    });
    const results = await application.jetstream().consumers.get('ASSET_RESULTS', 'results_user');
    const otherResults = await other
      .jetstream()
      .consumers.get('ASSET_RESULTS', 'results_wallpaper');
    const context = {
      specversion: '1.0',
      source: 'https://spoof.example/user',
      time: '2026-10-22T00:00:00.000Z',
      datacontenttype: 'application/json',
    };
    const create = {
      ...context,
      id: 'delete-create-event',
      type: 'asset.command.create',
      data: {
        commandId: 'delete-create',
        applicationReference: 'reusable-reference',
        assetType: 'picture',
        ownerSubject: 'delete-owner',
      },
    };
    const next = async (consumer: typeof results, commandId: string) => {
      for (let index = 0; index < 30; index++) {
        const message = await consumer.next({ expires: 5000 });
        if (!message) throw new Error('Missing command result');
        const event = message.json<{
          data: { commandId: string; assetId: string; outcome: string; reason?: string };
        }>();
        message.ack();
        if (event.data.commandId === commandId) return event.data;
      }
      throw new Error('Result backlog exceeded bounded test fixture');
    };
    try {
      await application.jetstream().publish('asset.commands.user.create', JSON.stringify(create));
      const created = await next(results, 'delete-create');
      const assetId = created.assetId;
      const deletion = {
        ...context,
        id: 'terminal-delete-event',
        type: 'asset.command.delete',
        data: {
          commandId: 'terminal-broker-delete',
          applicationReference: 'removal-intent',
          assetId,
        },
      };
      await other.jetstream().publish('asset.commands.wallpaper.delete', JSON.stringify(deletion));
      expect(await next(otherResults, deletion.data.commandId)).toMatchObject({
        outcome: 'rejected',
        reason: 'unavailable-asset',
      });
      expect(
        await runtime.runPromise(
          Lifecycle.use((s) =>
            s.inspect({ namespace: 'clerk-test', subject: 'delete-owner' }, assetId)
          )
        )
      ).toMatchObject({ kind: 'found' });
      await application.jetstream().publish(
        'asset.commands.user.delete',
        JSON.stringify({
          ...deletion,
          id: 'forged-body-event',
          data: {
            ...deletion.data,
            commandId: 'forged-body-delete',
            applicationId: 'user',
            ownerSubject: 'delete-owner',
          },
        })
      );
      expect(await next(results, 'forged-body-delete')).toMatchObject({
        outcome: 'rejected',
        reason: 'malformed-command',
      });
      await application.jetstream().publish(
        'asset.commands.user.delete',
        JSON.stringify({
          ...deletion,
          id: 'operation-conflict-event',
          data: { ...deletion.data, commandId: 'delete-create' },
        })
      );
      expect(await next(results, 'delete-create')).toMatchObject({
        outcome: 'rejected',
        reason: 'idempotency-conflict',
      });
      await application.jetstream().publish('asset.commands.user.delete', JSON.stringify(deletion));
      const deleted = await next(results, deletion.data.commandId);
      expect(deleted).toMatchObject({
        outcome: 'deleted',
        assetId,
        applicationReference: 'removal-intent',
      });
      await runtime.dispose();
      runtime = start();
      await runtime.runPromise(ProtectedCommandHealth);
      await application
        .jetstream()
        .publish(
          'asset.commands.user.delete',
          JSON.stringify({ ...deletion, id: 'terminal-delete-replay' })
        );
      expect(await next(results, deletion.data.commandId)).toEqual(deleted);
      await application
        .jetstream()
        .publish(
          'asset.commands.user.create',
          JSON.stringify({ ...create, id: 'deleted-create-replay' })
        );
      expect(await next(results, 'delete-create')).toEqual(created);
      await application.jetstream().publish(
        'asset.commands.user.delete',
        JSON.stringify({
          ...deletion,
          id: 'already-terminal-event',
          data: { ...deletion.data, commandId: 'already-terminal' },
        })
      );
      expect(await next(results, 'already-terminal')).toMatchObject({
        outcome: 'already-deleted',
        assetId,
      });
      expect(
        await runtime.runPromise(
          Lifecycle.use((s) =>
            s.inspect({ namespace: 'clerk-test', subject: 'delete-owner' }, assetId)
          )
        )
      ).toEqual({ kind: 'unavailable' });
    } finally {
      await other.close();
    }
  }
);

it(
  'reclaims an ambiguous real broker publication after process restart with the same occurrence and bytes',
  serviceCompositionTests,
  async () => {
    await runtime.dispose();
    const persistence = () =>
      ManagedRuntime.make(
        lifecyclePostgresLayer({
          databaseUrl: postgres.getConnectionUri(),
          revision: authority.identity,
          ...authority.delivery,
          leaseMs: 1000,
        })
      );
    let storeRuntime = persistence();
    try {
      const created = await storeRuntime.runPromise(
        LifecycleStore.use((store) =>
          store.accept({
            revision: authority.identity,
            applicationId: 'user',
            canonical: '["create","ambiguous"]',
            correlation: { commandId: 'ambiguous-publication', applicationReference: '' },
            context: {
              occurrence: { source: 'https://example.test/application', id: 'ambiguous-1' },
            },
            decision: {
              kind: 'create',
              assetType: 'picture',
              owner: { namespace: 'clerk-test', subject: 'ambiguous-owner' },
            },
          })
        )
      );
      if (created.outcome !== 'created') throw new Error('Expected Asset');
      const creationPublications = await storeRuntime.runPromise(
        ResultOutbox.use((outbox) => outbox.claim(10))
      );
      for (const publication of creationPublications) {
        const encodedCreation = encodeAssetResult(publication);
        await operator
          .jetstream()
          .publish(encodedCreation.subject, JSON.stringify(encodedCreation.event), {
            msgID: publication.id,
          });
        await storeRuntime.runPromise(ResultOutbox.use((outbox) => outbox.published(publication)));
      }
      await storeRuntime.runPromise(
        LifecycleStore.use((store) =>
          store.accept({
            revision: authority.identity,
            applicationId: 'user',
            canonical: '["delete","ambiguous"]',
            correlation: { commandId: 'ambiguous-delete-publication', applicationReference: '' },
            context: {
              occurrence: { source: 'https://example.test/application', id: 'ambiguous-delete-1' },
            },
            decision: {
              kind: 'delete',
              assetId: created.assetId,
              evidenceRetentionMsByType: { picture: 2592000000 },
            },
          })
        )
      );
      const first = (
        await storeRuntime.runPromise(ResultOutbox.use((outbox) => outbox.claim(1)))
      )[0];
      if (!first) throw new Error('Missing committed publication');
      expect(first.result).toMatchObject({ outcome: 'deleted', assetId: created.assetId });
      const encoded = encodeAssetResult(first);
      const initial = await operator
        .jetstream()
        .publish(encoded.subject, JSON.stringify(encoded.event), { msgID: first.id });
      expect(initial.duplicate).toBe(false);
      // The broker committed, but the process stopped before recording local completion.
      await storeRuntime.dispose();
      storeRuntime = persistence();
      let reclaimed: typeof first | undefined;
      await expect
        .poll(
          async () => {
            reclaimed = (
              await storeRuntime.runPromise(ResultOutbox.use((outbox) => outbox.claim(1)))
            )[0];
            return reclaimed?.id;
          },
          { timeout: 3000 }
        )
        .toBe(first.id);
      if (!reclaimed) throw new Error('Missing reclaimed publication');
      expect(encodeAssetResult(reclaimed)).toEqual(encoded);
      const retry = await operator
        .jetstream()
        .publish(encoded.subject, JSON.stringify(encoded.event), { msgID: reclaimed.id });
      expect(retry.duplicate).toBe(true);
      expect(retry.seq).toBe(initial.seq);
      const publication = reclaimed;
      await storeRuntime.runPromise(ResultOutbox.use((outbox) => outbox.published(publication)));
      expect(await storeRuntime.runPromise(ResultOutbox.use((outbox) => outbox.claim(1)))).toEqual(
        []
      );
      expect(
        await storeRuntime.runPromise(LifecycleStore.use((store) => store.find(created.assetId)))
      ).toBeNull();
    } finally {
      await storeRuntime.dispose();
    }
    runtime = start();
    await runtime.runPromise(ProtectedCommandHealth);
  }
);

it(
  'quarantines deletion during finite dependency failure, routes its actual notice and deletes only after deliberate recovery',
  serviceCompositionTests,
  async () => {
    const { createServer } = await import('node:http');
    const received: unknown[] = [];
    const server = createServer(async (request, response) => {
      if (request.headers.authorization !== 'Bearer operator-test-token') {
        response.writeHead(401).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      received.push(JSON.parse(Buffer.concat(chunks).toString()));
      response.writeHead(204).end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing notification address');
    const notifier = ManagedRuntime.make(
      operatorWebhookLayer({
        url,
        credential: authority.broker.service,
        applications: authority.applications,
        target: { url: `http://127.0.0.1:${address.port}/events`, token: 'operator-test-token' },
        ...authority.delivery,
      })
    );
    const created = await runtime.runPromise(
      Lifecycle.use((service) =>
        service.command(
          'user',
          {
            operation: 'create',
            commandId: 'quarantined-delete-create',
            applicationReference: '',
            assetType: 'picture',
            ownerSubject: 'quarantined-delete-owner',
          },
          { occurrence: { source: 'https://test/app', id: 'quarantined-delete-create' } }
        )
      )
    );
    if (created.outcome !== 'created') throw new Error('Expected Asset');
    const event = JSON.stringify({
      specversion: '1.0',
      id: 'bounded-quarantine',
      source: 'https://example.test/application',
      correlationid: 'quarantine-workflow',
      traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
      type: 'asset.command.delete',
      time: '2026-10-22T00:00:00.000Z',
      datacontenttype: 'application/json',
      data: { commandId: 'bounded-quarantine', applicationReference: '', assetId: created.assetId },
    });
    const bytes = Buffer.from(event + ' '.repeat(16384 - Buffer.byteLength(event)));
    const manager = await operator.jetstreamManager();
    try {
      await notifier.runPromise(OperatorNotificationHealth);
      await Effect.runPromise(
        activateLifecycle(postgres.getConnectionUri(), 'temporarily-inactive')
      );
      try {
        await application.jetstream().publish('asset.commands.user.delete', bytes);
        await expect
          .poll(async () => (await manager.streams.info('ASSET_QUARANTINE')).state.messages, {
            timeout: 5000,
          })
          .toBe(1);
        const stored = await manager.streams.getMessage('ASSET_QUARANTINE', { seq: 1 });
        const record = JSON.parse(stored.string());
        expect(record.data).toMatchObject({ reason: 'exhausted', attempts: 3 });
        expect(Buffer.from(record.data.encoded, 'base64')).toEqual(bytes);
        expect(stored.data.byteLength).toBeGreaterThan(16384);
        await expect
          .poll(() => received, { timeout: 5000 })
          .toEqual([
            {
              id: expect.stringMatching(/^[a-f0-9]{64}$/),
              applicationId: 'user',
              kind: 'command-quarantine',
              subject: 'asset.commands.user.delete',
              reason: 'exhausted',
              context: {
                occurrence: {
                  source: 'https://example.test/application',
                  id: 'bounded-quarantine',
                },
                correlationId: 'quarantine-workflow',
                traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
              },
            },
          ]);
        expect(
          (
            await pool.query(
              "SELECT count(*)::int AS count FROM asset_commands WHERE command_id='bounded-quarantine'"
            )
          ).rows[0].count
        ).toBe(0);
        expect(
          await runtime.runPromise(
            Lifecycle.use((s) =>
              s.inspect(
                { namespace: 'clerk-test', subject: 'quarantined-delete-owner' },
                created.assetId
              )
            )
          )
        ).toMatchObject({ kind: 'found' });
      } finally {
        await Effect.runPromise(activateLifecycle(postgres.getConnectionUri(), authority.identity));
      }
      await recoverQuarantine(operator, authority, 'user', 1);
      const recoveredSequence = (await manager.streams.info('ASSET_COMMANDS')).state.last_seq;
      expect(
        Buffer.from(
          (await manager.streams.getMessage('ASSET_COMMANDS', { seq: recoveredSequence })).data
        )
      ).toEqual(bytes);
      await expect
        .poll(
          async () =>
            (
              await pool.query(
                "SELECT result FROM asset_commands WHERE command_id='bounded-quarantine'"
              )
            ).rows[0]?.result,
          { timeout: 3000 }
        )
        .toMatchObject({ outcome: 'deleted', assetId: created.assetId });
      expect(
        await runtime.runPromise(
          Lifecycle.use((s) =>
            s.inspect(
              { namespace: 'clerk-test', subject: 'quarantined-delete-owner' },
              created.assetId
            )
          )
        )
      ).toEqual({ kind: 'unavailable' });
    } finally {
      await notifier.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
);

it(
  'hands excessively nested malformed input to durable quarantine without repeated application processing',
  serviceCompositionTests,
  async () => {
    const manager = await operator.jetstreamManager();
    const before = (await manager.streams.info('ASSET_QUARANTINE')).state.messages;
    const event = JSON.stringify({
      specversion: '1.0',
      id: 'deep-malformed',
      source: 'https://example.test/application',
      type: 'asset.command.create',
      time: '2026-10-22T00:00:00.000Z',
      datacontenttype: 'application/json',
      data: { commandId: 'deep-malformed', applicationReference: '', nested: null },
    }).replace('"nested":null', `"nested":${'['.repeat(5000)}0${']'.repeat(5000)}`);
    await application.jetstream().publish('asset.commands.user.create', event);
    await expect
      .poll(async () => (await manager.streams.info('ASSET_QUARANTINE')).state.messages, {
        timeout: 3000,
      })
      .toBe(before + 1);
    const sequence = (await manager.streams.info('ASSET_QUARANTINE')).state.last_seq;
    const record = JSON.parse(
      (await manager.streams.getMessage('ASSET_QUARANTINE', { seq: sequence })).string()
    );
    expect(record.data).toMatchObject({ reason: 'invalid', attempts: 1 });
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS count FROM asset_commands WHERE command_id='deep-malformed'"
        )
      ).rows[0].count
    ).toBe(0);
  }
);

it(
  'reports an essential stopped command worker while the broker and other application remain available',
  serviceCompositionTests,
  async () => {
    const manager = await operator.jetstreamManager();
    await manager.consumers.delete('ASSET_COMMANDS', 'commands_user');
    try {
      await expect
        .poll(() => runtime.runPromise(ProtectedCommandHealth.use((service) => service.check())), {
          timeout: 3000,
        })
        .toBe(false);
      expect((await manager.streams.info('ASSET_COMMANDS')).config.name).toBe('ASSET_COMMANDS');
    } finally {
      await runtime.dispose();
      await provisionAssetBroker(operator, authority, 'user');
      runtime = start();
      await runtime.runPromise(ProtectedCommandHealth);
    }
  }
);

it.each([
  ['missing', 1],
  ['toString', 1],
  ['user', 0],
  ['user', -1],
  ['user', 1.5],
  ['user', Number.NaN],
])(
  'refuses quarantine recovery for application %j at sequence %j',
  serviceCompositionTests,
  async (applicationId, sequence) => {
    await expect(recoverQuarantine(operator, authority, applicationId, sequence)).rejects.toThrow(
      'A configured application and quarantine sequence are required'
    );
  }
);

async function storeQuarantineRecord(type: string, subject: string, encoded: string) {
  const record = { source: 'https://wallpaperdb/asset', type, data: { subject, encoded } };
  return (await operator.jetstream().publish('asset.quarantine', JSON.stringify(record))).seq;
}

it(
  'refuses to replay a quarantined payload that is not canonical base64',
  serviceCompositionTests,
  async () => {
    const sequence = await storeQuarantineRecord(
      'asset.command.quarantined',
      'asset.commands.user.create',
      // Decodes leniently to "hi", whose canonical encoding is "aGk=".
      'aGk'
    );
    await expect(recoverQuarantine(operator, authority, 'user', sequence)).rejects.toThrow(
      'Invalid quarantine encoding'
    );
  }
);

it(
  'refuses to replay a quarantined notification to any subject but operator notifications',
  serviceCompositionTests,
  async () => {
    const manager = await operator.jetstreamManager();
    const commands = (await manager.streams.info('ASSET_COMMANDS')).state.last_seq;
    const sequence = await storeQuarantineRecord(
      'asset.notification.quarantined',
      'asset.commands.user.create',
      Buffer.from('{}').toString('base64')
    );
    await expect(recoverQuarantine(operator, authority, 'user', sequence)).rejects.toThrow(
      'Invalid notification recovery target'
    );
    expect((await manager.streams.info('ASSET_COMMANDS')).state.last_seq).toBe(commands);
  }
);

it(
  'refuses to replay a quarantined command the recovering application cannot route',
  serviceCompositionTests,
  async () => {
    const manager = await operator.jetstreamManager();
    const commands = (await manager.streams.info('ASSET_COMMANDS')).state.last_seq;
    const sequence = await storeQuarantineRecord(
      'asset.command.quarantined',
      'asset.commands.wallpaper.create',
      Buffer.from('{}').toString('base64')
    );
    await expect(recoverQuarantine(operator, authority, 'user', sequence)).rejects.toThrow(
      'Quarantined command needs correction before replay'
    );
    expect((await manager.streams.info('ASSET_COMMANDS')).state.last_seq).toBe(commands);
  }
);
