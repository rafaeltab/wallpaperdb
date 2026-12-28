import { once } from 'node:events';
import { createServer, type IncomingMessage, request, type ServerResponse } from 'node:http';
import type { OpenSearchGatewayOptions } from '../../../src/adapters/opensearch/index.js';
import { acquireSearchFixture } from '../../search-fixture.js';
import { deliverableAssetDocument as assetFor } from '../domain/assets.js';
import { rankingCases as references } from '../domain/color-ranking.js';

/** Puts a proxy in front of the search server and connects the search adapter through it. */
async function connectThroughProxy(
  options: OpenSearchGatewayOptions,
  handle: (incoming: IncomingMessage, outgoing: ServerResponse) => void
) {
  const proxy = createServer(handle);
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const address = proxy.address();
  if (address === null || typeof address === 'string') throw new Error('Expected TCP listener');
  const fixture = await acquireSearchFixture({
    ...options,
    url: `http://127.0.0.1:${address.port}`,
  });
  return {
    fixture,
    async close() {
      try {
        await fixture.dispose();
      } finally {
        proxy.closeAllConnections();
        await new Promise<void>((resolveClosed, reject) =>
          proxy.close((error) => (error ? reject(error) : resolveClosed()))
        );
      }
    },
  };
}

/** Fails, stalls, or misreports the write of one wallpaper document; forwards everything else. */
export async function startFaultyProjectionProxy(
  options: OpenSearchGatewayOptions,
  id: string,
  mode: 'stall' | 'conflict' | 'ambiguous' | 'unavailable'
) {
  let writes = 0;
  const { fixture, close } = await connectThroughProxy(options, (incoming, outgoing) => {
    const targeted = incoming.method === 'PUT' && incoming.url?.includes(`/_doc/${id}`);
    if (targeted) {
      writes++;
      if (mode === 'stall') return;
      if (mode === 'conflict' || mode === 'unavailable') {
        const status = mode === 'conflict' ? 409 : 503;
        const type = mode === 'conflict' ? 'version_conflict_engine_exception' : 'unavailable';
        outgoing.writeHead(status, { 'Content-Type': 'application/json' });
        outgoing.end(JSON.stringify({ error: { type }, status }));
        return;
      }
    }
    const forwarded = request(
      new URL(incoming.url ?? '/', options.url),
      { method: incoming.method, headers: incoming.headers },
      (response) => {
        if (targeted && mode === 'ambiguous') {
          response.resume();
          response.once('end', () => {
            outgoing.writeHead(200, { 'Content-Type': 'application/json' });
            outgoing.end(
              JSON.stringify({
                _index: options.wallpaperIndex,
                _id: 'wrong-id',
                result: 'updated',
                _shards: { failed: 0 },
              })
            );
          });
        } else {
          outgoing.writeHead(response.statusCode ?? 500, response.headers);
          response.pipe(outgoing);
        }
      }
    );
    forwarded.on('error', () => outgoing.destroy());
    incoming.pipe(forwarded);
  });
  return { project: fixture.project, writes: () => writes, dispose: close };
}

export async function startRankingFaultProxy(options: OpenSearchGatewayOptions) {
  let fault: string | undefined;
  let firstHit: unknown;
  let referenceHits: Array<{ _id: string }> = [];

  const { fixture, close } = await connectThroughProxy(options, (incoming, outgoing) => {
    const requestChunks: Buffer[] = [];
    let hasCursor = false;
    let scoreOrder: string | undefined;
    incoming.on('data', (chunk) => requestChunks.push(Buffer.from(chunk)));
    incoming.on('end', () => {
      if (incoming.url?.includes('/_search')) {
        const requested = JSON.parse(Buffer.concat(requestChunks).toString());
        hasCursor = requested.search_after !== undefined;
        scoreOrder = requested.sort?.[0]?._score;
      }
    });
    const forwarded = request(
      new URL(incoming.url ?? '/', options.url),
      { method: incoming.method, headers: incoming.headers },
      (response) => {
        if (incoming.url?.includes('/_search')) {
          const chunks: Buffer[] = [];
          response.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
          response.on('end', () => {
            const body = JSON.parse(Buffer.concat(chunks).toString());
            if (fault === undefined) {
              firstHit = body.hits.hits[0];
              if (!hasCursor) referenceHits = body.hits.hits;
            } else {
              if (fault === 'timeout') body.timed_out = true;
              if (fault === 'non-color-first-reverse-timeout' && hasCursor) body.timed_out = true;
              if (fault === 'shards') body._shards.failed = 1;
              if (fault === 'missing-id') delete body.hits.hits[0].fields.wallpaperId;
              if (fault === 'duplicate-id') body.hits.hits.push(body.hits.hits[0]);
              if (fault === 'score') body.hits.hits[0]._score = -1;
              if (fault === 'score-and-sort') {
                const changed = body.hits.hits[0]._score + 0.01;
                body.hits.hits[0]._score = changed;
                body.hits.hits[0].sort[0] = changed;
              }
              if (fault === 'utility-above-one') {
                const key = references[0].ranking.utilities[0].key;
                body.hits.hits[0].fields[`utilities.${key}`] = [2];
                body.hits.hits[0]._score = 2;
                body.hits.hits[0].sort[0] = 2;
              }
              if (fault === 'missing-ready') delete body.hits.hits[0]._source.colorReady;
              if (fault === 'incompatible-ready') {
                body.hits.hits[0]._source.colorReady = 'older-utility-version';
              }
              if (fault.includes('wrong-profile')) {
                body.hits.hits[0]._source.userId = 'outside-profile';
              }
              if (fault.includes('wrong-rendition')) {
                body.hits.hits[0]._source.asset = assetFor('wrong-rendition', 800, 720);
              }
              if (fault === 'sort') body.hits.hits[0].sort[1] = 'different';
              if (fault.startsWith('order')) body.hits.hits.reverse();
              if (fault.startsWith('stale')) body.hits.hits[0] = firstHit;
              if (
                fault.startsWith('cursor-skip-full') &&
                hasCursor &&
                scoreOrder === (fault.endsWith('-asc') ? 'asc' : 'desc')
              ) {
                const lastId = body.hits.hits.at(-1)?._id;
                const lastPosition = referenceHits.findIndex((hit) => hit._id === lastId);
                const replacement = referenceHits[lastPosition + 1];
                if (replacement) {
                  body.hits.hits.splice(1, 1);
                  body.hits.hits.push(replacement);
                }
              }
              if (
                fault.startsWith('first-skip-full') &&
                !hasCursor &&
                scoreOrder === (fault.endsWith('-asc') ? 'asc' : 'desc')
              ) {
                const lastId = body.hits.hits.at(-1)?._id;
                const lastPosition = referenceHits.findIndex((hit) => hit._id === lastId);
                const replacement = referenceHits[lastPosition + 1];
                if (replacement) {
                  body.hits.hits.shift();
                  body.hits.hits.push(replacement);
                }
              }
              if (fault.includes('cursor') && hasCursor) {
                if (fault.includes('interior')) body.hits.hits.splice(1, 1);
                if (fault.includes('terminal')) body.hits.hits.pop();
                if (fault.includes('empty')) body.hits.hits = [];
              }
              if (fault === 'total') body.hits.total.relation = 'gte';
              if (fault === 'truncated') body.hits.hits.pop();
            }
            outgoing.writeHead(response.statusCode ?? 500, { 'content-type': 'application/json' });
            outgoing.end(JSON.stringify(body));
          });
        } else {
          outgoing.writeHead(response.statusCode ?? 500, response.headers);
          response.pipe(outgoing);
        }
      }
    );
    forwarded.on('error', () => outgoing.destroy());
    incoming.pipe(forwarded);
  });

  return {
    adapter: fixture.adapter,
    injectFault(next: string | undefined) {
      fault = next;
    },
    reset() {
      fault = undefined;
      firstHit = undefined;
    },
    close,
  };
}

/** Forwards to OpenSearch, but holds the first document written to one index until it is released. */
export async function holdFirstWrite(target: string, index: string) {
  let onHeld = () => {};
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    onHeld = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let waiting = true;
  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const path = request.url ?? '/';
      const writes = [`/${index}/_doc/`, `/${index}/_create/`].some((start) =>
        path.startsWith(start)
      );
      if (waiting && writes && request.method === 'PUT') {
        waiting = false;
        onHeld();
        await released;
      }
      const { authorization, 'content-type': contentType } = request.headers;
      const answer = await fetch(new URL(path, target), {
        method: request.method,
        headers: {
          ...(authorization ? { authorization } : {}),
          ...(contentType ? { 'content-type': contentType } : {}),
        },
        ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
      });
      const body = Buffer.from(await answer.arrayBuffer());
      response.writeHead(answer.status, {
        'content-type': answer.headers.get('content-type') ?? 'application/json',
      });
      response.end(body);
    } catch {
      response.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
  return {
    url: `http://127.0.0.1:${address.port}`,
    held,
    release,
    async close() {
      release();
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
}
