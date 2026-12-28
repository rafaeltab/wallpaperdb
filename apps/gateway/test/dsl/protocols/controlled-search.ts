import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Effect, Layer, Logger, ManagedRuntime } from 'effect';
import {
  OpenSearchGateway,
  type OpenSearchGatewayOptions,
  openSearchLayer,
} from '../../../src/adapters/opensearch/index.js';
import { BackfillStore } from '../../../src/capabilities/backfill/index.js';
import { colorUtilityFields } from '../../../src/capabilities/catalogue/index.js';
import { TombstoneStore } from '../../../src/capabilities/tombstones/index.js';
import { SearchAdapterClient } from './search-client.js';

/** A supplied wire mapping tests inspection only; native contracts prove server acceptance. */
export function wallpaperMapping() {
  const properties: Record<string, Record<string, unknown>> = {
    wallpaperId: { type: 'keyword' },
    userId: { type: 'keyword' },
    colorReady: { type: 'keyword' },
    colorSnapshot: { type: 'object', enabled: false },
    colorOrder: { type: 'keyword', index: false },
    uploadedAt: { type: 'date' },
    updatedAt: { type: 'date' },
    utilities: {
      dynamic: 'strict',
      properties: Object.fromEntries(colorUtilityFields.map((key) => [key, { type: 'float' }])),
    },
  };
  return { _source: { excludes: ['utilities'] }, properties };
}

export function json(response: ServerResponse, body: unknown, status = 200) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
}

/** The indices that exist from the start, under the names Gateway gives them by default. */
const endpointIndices = {
  wallpaperIndex: 'wallpapers',
  profileIndex: 'profiles',
  assetColorsIndex: 'asset-colors',
  assetCapabilitiesIndex: 'asset-capabilities',
};

export async function startSearchEndpoint(
  respond: (request: IncomingMessage, response: ServerResponse) => void,
  mapping: unknown = wallpaperMapping()
) {
  const existing = Object.values(endpointIndices).map((name) => `/${name}`);
  const server = createServer((request, response) => {
    request.resume();
    if (request.method === 'HEAD' && existing.includes(request.url ?? '')) {
      response.writeHead(200);
      response.end();
    } else if (request.method === 'GET' && request.url === '/wallpapers/_mapping') {
      json(response, { wallpapers: { mappings: mapping } });
    } else if (request.method === 'GET' && request.url?.endsWith('/_mapping')) {
      json(response, { [request.url.split('/')[1] ?? '']: { mappings: {} } });
    } else if (request.method === 'PUT' && request.url?.endsWith('/_mapping')) {
      json(response, { acknowledged: true });
    } else {
      respond(request, response);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
  return {
    options: { url: `http://127.0.0.1:${address.port}`, ...endpointIndices },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    },
  };
}

export async function withSearchEndpoint<T>(
  respond: (request: IncomingMessage, response: ServerResponse) => void,
  use: (options: { url: string; wallpaperIndex: string; profileIndex: string }) => Promise<T>,
  mapping?: unknown
) {
  const endpoint = await startSearchEndpoint(respond, mapping);
  try {
    return await use(endpoint.options);
  } finally {
    await endpoint.close();
  }
}

export async function withControlledSearch<T>(
  respond: (request: IncomingMessage, response: ServerResponse) => void,
  use: (adapter: SearchAdapterClient, dispose: () => Promise<void>) => Promise<T>
) {
  return withSearchEndpoint(respond, async (options) => {
    const runtime = ManagedRuntime.make(openSearchLayer(options));
    try {
      const adapter = new SearchAdapterClient(await runtime.runPromise(OpenSearchGateway));
      return await use(adapter, () => runtime.dispose());
    } finally {
      await runtime.dispose();
    }
  });
}

/** Why the adapter refuses to start. Rejects if it starts. */
export function searchStartupFailure(options: OpenSearchGatewayOptions) {
  return Effect.runPromise(Layer.build(openSearchLayer(options)).pipe(Effect.scoped, Effect.flip));
}

export interface BackfillRecords {
  readonly caughtUp: boolean;
  report(...run: Parameters<BackfillStore['report']>): Promise<boolean>;
}

/** Rejects with the startup error if the adapter refuses to start. */
export async function withBackfillRecords<T>(
  options: OpenSearchGatewayOptions,
  use: (records: BackfillRecords) => Promise<T> | T
): Promise<T> {
  const runtime = ManagedRuntime.make(openSearchLayer(options));
  try {
    const store = await runtime.runPromise(BackfillStore);
    return await use({
      caughtUp: store.caughtUp,
      report: (...run) => Effect.runPromise(store.report(...run)),
    });
  } finally {
    await runtime.dispose();
  }
}

/** Why a tombstone sweep fails, with what it logs. Rejects if the sweep succeeds. */
export async function tombstoneSweepFailure(
  options: OpenSearchGatewayOptions,
  storedUntil: string
) {
  const logged: string[] = [];
  const failure = await Effect.runPromise(
    TombstoneStore.use((store) => store.removeStoredUntil(storedUntil)).pipe(
      Effect.flip,
      Effect.provide(
        Layer.merge(
          openSearchLayer(options),
          Logger.layer([Logger.map(Logger.formatJson, (line) => void logged.push(line))])
        )
      )
    )
  );
  return { failure, logged };
}
