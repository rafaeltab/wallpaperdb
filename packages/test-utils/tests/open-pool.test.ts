import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { expect, it } from 'vitest';
import { openPool } from '../src/postgres.js';
import { packageInterfaceIntegrationTests } from './helpers/tags.js';

const authenticated = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0]);
const readyForQuery = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]);

it(
  'closes only after PostgreSQL has closed every connection',
  packageInterfaceIntegrationTests,
  async () => {
    // Accepts logins but keeps its half of each connection open, like a server slow to disconnect.
    const connections: Socket[] = [];
    const server = createServer({ allowHalfOpen: true }, (socket) => {
      connections.push(socket);
      socket.once('data', () => socket.write(Buffer.concat([authenticated, readyForQuery])));
      socket.resume();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing server address');
      const { pool, close } = openPool(`postgresql://test@127.0.0.1:${address.port}/test`);
      const clients = await Promise.all([pool.connect(), pool.connect()]);
      for (const client of clients) client.release();
      const [first, second] = connections;
      if (!first || !second) throw new Error('Missing connections');
      const goodbyes = Promise.all([once(first, 'end'), once(second, 'end')]);

      let closed = false;
      const closing = close().then(() => {
        closed = true;
      });
      await goodbyes;
      expect(closed).toBe(false);

      const firstClosed = once(first, 'close');
      first.end();
      await firstClosed;
      expect(closed).toBe(false);

      second.end();
      await closing;
    } finally {
      for (const connection of connections) connection.destroy();
      server.close();
      await once(server, 'close');
    }
  }
);
