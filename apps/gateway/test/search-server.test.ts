import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { SearchServer } from './dsl/protocols/search-server.js';
import { functionalDetailTests } from './tags.js';

function request(method: string, url: string, body?: object): IncomingMessage {
  const payload = body === undefined ? [] : [JSON.stringify(body)];
  return Object.assign(Readable.from(payload), { method, url }) as IncomingMessage;
}

describe('Controlled search server', functionalDetailTests, () => {
  it('rejects unsupported operations instead of storing their payloads as documents', async () => {
    const server = new SearchServer();
    const [, updateStatus] = await server.respond(
      request('POST', '/profiles/_update/p1', { script: { source: 'ctx.op = "noop"' } })
    );
    expect(updateStatus).toBe(501);

    const [, searchStatus] = await server.respond(
      request('POST', '/wallpapers/_search', { query: { match_all: {} } })
    );
    expect(searchStatus).toBe(501);

    const [, readStatus] = await server.respond(request('GET', '/profiles/_doc/p1'));
    expect(readStatus).toBe(404);
  });

  it('defers DELETE mutation until after reply and preserves the document on failure', async () => {
    const server = new SearchServer();
    await server.respond(request('PUT', '/wallpapers/_doc/w1', { wallpaperId: 'w1' }));

    server.failing.add('delete');
    const [, failedStatus] = await server.respond(request('DELETE', '/wallpapers/_doc/w1'));
    expect(failedStatus).toBe(503);
    const [afterFailure, afterFailureStatus] = await server.respond(
      request('GET', '/wallpapers/_doc/w1')
    );
    expect(afterFailureStatus).toBe(200);
    expect(afterFailure).toMatchObject({ _source: { wallpaperId: 'w1' } });

    server.failing.clear();
    const release = server.hold('delete wallpapers/w1');
    const deleting = server.respond(request('DELETE', '/wallpapers/_doc/w1'));
    await server.waitFor('delete wallpapers/w1', 1);
    const [, whileHeldStatus] = await server.respond(request('GET', '/wallpapers/_doc/w1'));
    expect(whileHeldStatus).toBe(200);

    release();
    const [, deletedStatus] = await deleting;
    expect(deletedStatus).toBe(200);
    const [, afterDeleteStatus] = await server.respond(request('GET', '/wallpapers/_doc/w1'));
    expect(afterDeleteStatus).toBe(404);
  });

  it('reports found flags on _mget responses', async () => {
    const server = new SearchServer();
    await server.respond(request('PUT', '/profiles/_doc/p1', { id: 'p1' }));

    const [body, status] = await server.respond(
      request('POST', '/profiles/_mget', { ids: ['p1', 'missing'] })
    );
    expect(status).toBe(200);
    expect(body).toEqual({
      docs: [{ found: true, _source: { id: 'p1' } }, { found: false }],
    });
  });
});
