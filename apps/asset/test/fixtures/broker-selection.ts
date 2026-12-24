import { connect } from 'nats';
import { assetBrokerTransport } from '../../src/adapters/nats/index.js';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { runOperator } from '../../scripts/operator.js';
import { readAuthority } from '../../src/authority.js';
import { Lifecycle, ResultOutbox } from '../../src/capabilities/lifecycle/index.js';
import {
  protectedCommandsLayer,
  ProtectedCommandHealth,
  operatorWebhookLayer,
  OperatorNotificationHealth,
} from '../../src/adapters/commands/index.js';
import {
  sourceConfirmationsLayer,
  SourceConfirmationHealth,
} from '../../src/adapters/sources/index.js';
import { SourceAcceptanceOutbox } from '../../src/capabilities/sources/index.js';
import { natsEventsLayer, EventsHealth } from '../../src/adapters/events/index.js';

import { cleanupWorkerLayer, CleanupHealth } from '../../src/adapters/cleanup/index.js';
import { Cleanup, CleanupStore } from '../../src/capabilities/cleanup/index.js';

const [path, ...attempts] = process.argv.slice(2);
if (!path || !attempts.length || attempts.length % 2) throw new Error('Fixture arguments required');
const authority = readAuthority(path);
const user = authority.applications.user;
if (!user) throw new Error('Missing User authority fixture');
const applications = { user };
const shared = {
  credential: authority.broker.service,
  applications,
  maxAckPending: authority.broker.maxAckPending,
  ...authority.delivery,
};
const controlled = Layer.merge(
  Layer.succeed(Lifecycle, {
    command: () => Effect.die('No commands expected'),
    inspect: () => Effect.die('No inspection expected'),
    owned: () => Effect.die('No listing expected'),
  }),
  Layer.succeed(ResultOutbox, {
    claim: () => Effect.succeed([]),
    pendingAlerts: () => Effect.succeed([]),
    published: () => Effect.void,
    failed: () => Effect.void,
    alerted: () => Effect.void,
    recover: () => Effect.succeed(false),
  })
);
async function select(mode: string, url: string, path: string) {
  const options = { ...shared, url };
  if (mode === 'operator') {
    await runOperator(['provision', '--url', url, '--authority-file', path]);
  } else if (mode === 'commands') {
    const runtime = ManagedRuntime.make(
      protectedCommandsLayer(options).pipe(Layer.provide(controlled))
    );
    try {
      await runtime.runPromise(ProtectedCommandHealth);
    } finally {
      await runtime.dispose();
    }
  } else if (mode === 'sources') {
    const runtime = ManagedRuntime.make(
      sourceConfirmationsLayer(options).pipe(
        Layer.provide(
          Layer.succeed(SourceAcceptanceOutbox, {
            claim: () => Effect.succeed([]),
            pendingAlerts: () => Effect.succeed([]),
            published: () => Effect.void,
            failed: () => Effect.void,
            alerted: () => Effect.void,
            recover: () => Effect.succeed(false),
          })
        )
      )
    );
    try {
      const health = await runtime.runPromise(SourceConfirmationHealth);
      if (!(await runtime.runPromise(health.check())))
        throw new Error('Source publisher unavailable');
    } finally {
      await runtime.dispose();
    }
  } else if (mode === 'cleanup') {
    const runtime = ManagedRuntime.make(
      cleanupWorkerLayer(options).pipe(
        Layer.provide(
          Layer.merge(
            Layer.succeed(Cleanup, {
              run: () => Effect.succeed({ completed: 0, failed: 0 }),
              expireCommands: () => Effect.succeed(0),
              expireOwnerFences: () => Effect.succeed(0),
            }),
            Layer.succeed(CleanupStore, {
              claim: () => Effect.succeed([]),
              materialized: () => Effect.succeed([]),
              forgetMaterialized: () => Effect.void,
              completed: () => Effect.void,
              failed: () => Effect.void,
              pendingAlerts: () => Effect.succeed([]),
              alerted: () => Effect.void,
              recover: () => Effect.succeed(false),
              expireCommands: () => Effect.succeed(0),
              expireOwnerFences: () => Effect.succeed(0),
            })
          )
        )
      )
    );
    try {
      const health = await runtime.runPromise(CleanupHealth);
      if (!(await runtime.runPromise(health.check()))) throw new Error('Cleanup unavailable');
    } finally {
      await runtime.dispose();
    }
  } else if (mode === 'notifications') {
    const runtime = ManagedRuntime.make(
      operatorWebhookLayer({ ...options, target: authority.operatorNotification })
    );
    try {
      await runtime.runPromise(OperatorNotificationHealth);
    } finally {
      await runtime.dispose();
    }
  } else if (mode === 'legacy-setup') {
    const connection = await connect({ ...assetBrokerTransport(url), timeout: 5000 });
    try {
      const manager = await connection.jetstreamManager();
      await manager.streams.add({ name: 'ASSET', subjects: ['asset.>'] });
    } finally {
      await connection.close();
    }
  } else if (mode === 'events') {
    const runtime = ManagedRuntime.make(
      natsEventsLayer({ url, stream: 'ASSET', serviceName: 'asset-test' })
    );
    try {
      await runtime.runPromise(EventsHealth);
    } finally {
      await runtime.dispose();
    }
  } else throw new Error('Unknown fixture mode');
}
// One process serves every attempt that shares its trust settings, since starting one dominates the cost.
for (let index = 0; index < attempts.length; index += 2) {
  const mode = attempts[index] ?? '';
  let outcome = 'accepted';
  try {
    await select(mode, attempts[index + 1] ?? '', path);
  } catch {
    outcome = 'refused';
  }
  process.stdout.write(`\nbroker-selection: ${mode} ${outcome}\n`);
}
