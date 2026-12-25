import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { Effect, Layer, Logger } from 'effect';
import { expect, it, onTestFinished } from 'vitest';
import {
  AssetHealth,
  DatabaseHealth,
  databaseHealthLayer,
  s3HealthLayer,
} from '../src/adapters/assets/index.js';
import { drivenAdapterUnitTests } from './helpers/tags.js';

function message(type: string, body: Buffer) {
  const length = Buffer.alloc(4);
  length.writeInt32BE(body.length + 4);
  return Buffer.concat([Buffer.from(type), length, body]);
}
const ready = message('Z', Buffer.from('I'));

/** Speaks enough PostgreSQL to answer the first query, then drops every later one. */
async function droppingDatabase() {
  let queries = 0;
  const server = createServer((socket) => {
    socket.once('data', () => {
      socket.write(Buffer.concat([message('R', Buffer.alloc(4)), ready]));
      socket.on('data', (data) => {
        if (data.toString('latin1', 0, 1) !== 'Q') return;
        queries += 1;
        if (queries > 1) socket.destroy();
        else socket.write(Buffer.concat([message('C', Buffer.from('SELECT 1\0')), ready]));
      });
    });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => void server.close());
  const { port } = server.address() as AddressInfo;
  return `postgresql://asset:asset@127.0.0.1:${port}/asset?sslmode=disable`;
}

function recordedLogs() {
  const logs: unknown[] = [];
  return { logs, layer: Logger.layer([Logger.make(({ message }) => logs.push(message))]) };
}

it(
  'reports the database unhealthy when it drops the connection during a probe',
  drivenAdapterUnitTests,
  async () => {
    const { logs, layer } = recordedLogs();
    const databaseUrl = await droppingDatabase();
    await expect(
      Effect.runPromise(
        DatabaseHealth.use((health) => health.check).pipe(
          Effect.provide(Layer.merge(databaseHealthLayer({ databaseUrl }), layer))
        )
      )
    ).resolves.toBe(false);
    expect(JSON.stringify(logs)).toContain('database_health');
  }
);

it('logs a failed storage probe', drivenAdapterUnitTests, async () => {
  const { logs, layer } = recordedLogs();
  const storage = s3HealthLayer({
    endpoint: 'http://127.0.0.1:1',
    region: 'us-east-1',
    accessKeyId: 'key',
    secretAccessKey: 'secret',
    bucket: 'wallpapers',
  });
  await expect(
    Effect.runPromise(
      AssetHealth.use((health) => health.check()).pipe(Effect.provide(Layer.merge(storage, layer)))
    )
  ).rejects.toThrow();
  expect(JSON.stringify(logs)).toContain('storage_health');
});
