import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { connect, type NatsConnection } from 'nats';
import { GenericContainer, Wait } from 'testcontainers';
import {
  protectedCommandsLayer,
  provisionAssetBroker,
  renderBrokerConfiguration,
} from '../../src/adapters/commands/index.js';
import { activateLifecycle, lifecyclePostgresLayer } from '../../src/adapters/lifecycle/index.js';
import type { Authority } from '../../src/authority.js';
import { lifecycleLayer } from '../../src/capabilities/lifecycle/index.js';
import { migrateAsset, openPool } from '../helpers/postgres.js';

/** Real PostgreSQL and a protected broker, provisioned for the authority's applications. */
export async function startCommandStack(authority: Authority) {
  const postgres = await new PostgreSqlContainer('postgres:16-alpine').start();
  const { pool, close: closePool } = openPool(postgres.getConnectionUri());
  await migrateAsset(pool);
  await Effect.runPromise(activateLifecycle(postgres.getConnectionUri(), authority));
  const broker = await new GenericContainer('nats:2.10-alpine')
    .withCopyContentToContainer([
      { content: renderBrokerConfiguration(authority), target: '/etc/nats/asset.conf' },
    ])
    .withCommand(['-c', '/etc/nats/asset.conf'])
    .withExposedPorts(4222)
    .withWaitStrategy(Wait.forLogMessage('Server is ready'))
    .start();
  const url = `nats://${broker.getHost()}:${broker.getMappedPort(4222)}`;
  const connections: NatsConnection[] = [];
  const connectAs = async (user: string, pass: string, inboxPrefix?: string) => {
    const connection = await connect({ servers: url, user, pass, inboxPrefix });
    connections.push(connection);
    return connection;
  };
  const operator = await connectAs('asset-operator_user', authority.broker.operator.password);
  await provisionAssetBroker(operator, authority, 'user');
  await provisionAssetBroker(
    await connectAs('asset-operator_wallpaper', authority.broker.operator.password),
    authority,
    'wallpaper'
  );
  const application = await connectAs('user-1', 'user-secret', '_ASSET_INBOX.user');
  return {
    postgres,
    pool,
    url,
    operator,
    application,
    connectAs,
    start: () => {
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
    },
    close: async () => {
      await Promise.all(connections.map((connection) => connection.close()));
      await closePool();
      await broker.stop();
      await postgres.stop();
    },
  };
}
