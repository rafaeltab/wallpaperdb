import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { inspect } from 'node:util';
import { Effect, Logger } from 'effect';
import { describe, expect, it, onTestFinished } from 'vitest';
import { assetPicturesLayer } from '../src/adapters/picture-imports/index.js';
import { AssetPictures } from '../src/capabilities/picture-imports/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const target = { assetId: 'asset/1', profileId: 'private-owner', intentId: 'attachment-1' };
const candidate = { candidateId: 'candidate/1', status: 'ready', expiresAt: 'later' };

async function asset(
  answer: { status: number; body?: unknown; headers?: Record<string, string> } | 'silence',
  timeoutMs = 60_000
) {
  const requests: {
    method?: string;
    url?: string;
    headers: IncomingHttpHeaders;
    body: string;
  }[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const { method, url, headers } = request;
    requests.push({ method, url, headers, body: Buffer.concat(chunks).toString() });
    if (answer !== 'silence')
      response.writeHead(answer.status, answer.headers).end(JSON.stringify(answer.body ?? {}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing Asset address');
  const logs: unknown[] = [];
  return {
    requests,
    logs,
    run: <A, E>(use: (pictures: AssetPictures) => Effect.Effect<A, E>) =>
      Effect.runPromise(
        AssetPictures.use(use).pipe(
          Effect.provide(
            assetPicturesLayer({
              origin: `http://127.0.0.1:${address.port}`,
              token: 'private-token',
              timeoutMs,
            })
          ),
          Effect.provide(Logger.layer([Logger.make(({ message }) => logs.push(message))]))
        )
      ),
  };
}
const picture = Buffer.from('canonical picture');

describe('Asset client for imported pictures', drivenAdapterIntegrationTests, () => {
  it('uploads the picture on its Owner’s behalf without naming them in the URL', async () => {
    const service = await asset({ status: 200, body: candidate });
    expect(await service.run((pictures) => pictures.submit(target, picture))).toEqual({
      _tag: 'Ready',
      candidateId: 'candidate/1',
    });
    expect(service.requests).toMatchObject([
      {
        method: 'PUT',
        url: '/internal/assets/asset%2F1/first-source',
        headers: {
          authorization: 'Bearer private-token',
          'x-owner-subject': 'private-owner',
          'x-correlation-id': 'attachment-1',
          'content-type': 'application/octet-stream',
        },
        body: 'canonical picture',
      },
    ]);
  });

  it('accepts the uploaded candidate', async () => {
    const service = await asset({ status: 202, body: { ...candidate, status: 'accepting' } });
    expect(await service.run((pictures) => pictures.accept(target, 'candidate/1'))).toBe(
      'accepted'
    );
    expect(service.requests).toMatchObject([
      {
        method: 'POST',
        url: '/internal/assets/asset%2F1/first-source/candidate%2F1/accept',
        headers: { 'x-owner-subject': 'private-owner', 'x-correlation-id': 'attachment-1' },
      },
    ]);
  });

  it.each([
    { answer: { status: 200, body: { ...candidate, status: 'accepted' } }, outcome: 'Ready' },
    {
      answer: { status: 200, body: { ...candidate, status: 'rejected', reason: 'square-size' } },
      outcome: 'lasting',
    },
    ...['candidate-expired', 'temporary-input-expired'].map((reason) => ({
      answer: { status: 200, body: { ...candidate, status: 'rejected', reason } },
      outcome: 'temporary',
    })),
    { answer: { status: 200, body: { ...candidate, status: 'cancelled' } }, outcome: 'temporary' },
    { answer: { status: 404 }, outcome: 'temporary' },
    { answer: { status: 409 }, outcome: 'temporary' },
    { answer: { status: 413 }, outcome: 'lasting' },
    { answer: { status: 422 }, outcome: 'lasting' },
  ])('reads upload answer $answer as $outcome', async ({ answer, outcome }) => {
    const service = await asset(answer);
    expect(await service.run((pictures) => pictures.submit(target, picture))).toEqual(
      outcome === 'Ready'
        ? { _tag: 'Ready', candidateId: 'candidate/1' }
        : { _tag: 'Refused', lasting: outcome === 'lasting' }
    );
  });

  it.each([
    { status: 200, body: { ...candidate, status: 'rejected' } },
    { status: 200, body: { ...candidate, status: 'cancelled' } },
    { status: 404 },
    { status: 409 },
    { status: 422 },
  ])('reads acceptance answer %o as refused', async (answer) => {
    const service = await asset(answer);
    expect(await service.run((pictures) => pictures.accept(target, 'candidate/1'))).toBe('refused');
  });

  it.each([
    { name: 'a refused credential', answer: { status: 401 } },
    { name: 'an outage', answer: { status: 503 } },
    { name: 'an unreadable answer', answer: { status: 200, body: {} } },
    { name: 'a redirect', answer: { status: 307, headers: { location: 'http://127.0.0.1:1/' } } },
    { name: 'no answer', answer: 'silence' as const, timeoutMs: 100 },
  ])('reports $name as unavailable without private data', async ({ answer, timeoutMs }) => {
    const service = await asset(answer, timeoutMs);
    const failure = await service
      .run((pictures) => pictures.submit(target, picture))
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({
      _tag: 'PictureImportUnavailable',
      operation: 'submit-picture',
    });
    expect(service.logs).toHaveLength(1);
    const shown = inspect([failure, service.logs], { depth: 10 });
    expect(shown).not.toContain('private-owner');
    expect(shown).not.toContain('private-token');
  });
});
