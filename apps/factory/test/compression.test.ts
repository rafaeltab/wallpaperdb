import { gunzipSync } from 'node:zlib';
import { drivingAdapterUnitTests } from '@wallpaperdb/factory-test-fixtures';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { compressResponses } from '../src/http/index.js';

const large = { items: Array.from({ length: 200 }, (_, id) => ({ id, title: 'Work item' })) };

function server() {
  const app = Fastify();
  compressResponses(app);
  app.get('/large', (_request, reply) => reply.header('etag', '"r1"').send(large));
  app.get('/small', () => ({ status: 'ok' }));
  return app;
}

it(
  'compresses a large response for a client that accepts gzip',
  drivingAdapterUnitTests,
  async () => {
    const response = await server().inject({
      url: '/large',
      headers: { 'accept-encoding': 'gzip, deflate, br' },
    });
    expect(response.headers).toMatchObject({
      'content-encoding': 'gzip',
      vary: 'accept-encoding',
      etag: '"r1"',
      'content-length': String(response.rawPayload.length),
    });
    expect(JSON.parse(gunzipSync(response.rawPayload).toString())).toEqual(large);
    expect(response.rawPayload.length).toBeLessThan(JSON.stringify(large).length / 5);
  }
);

it.each([undefined, 'br', 'gzip;q=0', 'identity'])(
  'sends a large response as is when the client accepts %s',
  drivingAdapterUnitTests,
  async (encoding) => {
    const response = await server().inject({
      url: '/large',
      headers: encoding === undefined ? {} : { 'accept-encoding': encoding },
    });
    expect(response.headers['content-encoding']).toBeUndefined();
    expect(response.headers).toMatchObject({ vary: 'accept-encoding', etag: '"r1"' });
    expect(response.json()).toEqual(large);
  }
);

it('leaves a small response uncompressed', drivingAdapterUnitTests, async () => {
  const response = await server().inject({
    url: '/small',
    headers: { 'accept-encoding': 'gzip' },
  });
  expect(response.headers['content-encoding']).toBeUndefined();
  expect(response.json()).toEqual({ status: 'ok' });
});
