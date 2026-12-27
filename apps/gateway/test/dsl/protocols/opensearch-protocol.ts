import { once } from 'node:events';
import { createServer, request as forwardHttpRequest } from 'node:http';
import { Client } from '@opensearch-project/opensearch';
import { Context, Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import {
  type OpenSearchGatewayOptions,
  openSearchLayer,
} from '../../../src/adapters/opensearch/index.js';
import { BackfillStore } from '../../../src/capabilities/backfill/index.js';
import type {
  ProfileSearchSelection,
  SearchSelection,
} from '../../../src/capabilities/catalogue/index.js';
import type { ProjectionChange } from '../../../src/capabilities/projection/index.js';
import {
  json as writeJsonResponse,
  wallpaperMapping,
  withControlledSearch,
  withSearchEndpoint,
} from '../../helpers/controlled-search.js';
import { applied, apply, unavailable, withSearchServer } from '../../helpers/search-server.js';
import {
  acquireSearchFixture,
  createSearchFixture,
  searchSetupTimeout,
} from '../../search-fixture.js';

export {
  applied,
  apply,
  searchSetupTimeout,
  unavailable,
  wallpaperMapping,
  withControlledSearch,
  withSearchEndpoint,
  withSearchServer,
  writeJsonResponse,
};

export function acquireScopedOpenSearch() {
  return Effect.gen(function* () {
    const indices = yield* Effect.acquireRelease(
      Effect.promise(async () => {
        const fixture = createSearchFixture();
        await fixture.connect();
        return fixture;
      }),
      (fixture) => Effect.promise(() => fixture.destroy())
    );
    const catalogue = yield* Effect.acquireRelease(
      Effect.promise(() => acquireSearchFixture(indices.options)),
      (fixture) => Effect.promise(() => fixture.dispose())
    );
    const client = yield* Effect.acquireRelease(
      Effect.sync(() => new Client({ node: indices.options.url })),
      (c) => Effect.promise(() => c.close())
    );
    const count = (index: string) =>
      Effect.promise(async () => {
        await client.indices.refresh({ index });
        return (await client.count({ index })).body.count;
      });
    return {
      ...catalogue,
      indices,
      client,
      colorRecords: () => count(indices.options.assetColorsIndex),
      assetRecords: () => count(indices.options.assetCapabilitiesIndex),
    };
  });
}

export class LiveOpenSearchProtocol {
  readonly search = createSearchFixture();
  private acquired: Awaited<ReturnType<typeof acquireSearchFixture>> | undefined;
  private rawClient: Client | undefined;
  private counter = 0;

  get fixture() {
    if (!this.acquired) throw new Error('Connect LiveOpenSearchProtocol before accessing fixture');
    return this.acquired;
  }

  get client() {
    if (!this.rawClient) throw new Error('Connect LiveOpenSearchProtocol before accessing client');
    return this.rawClient;
  }

  get options() {
    return this.search.options;
  }

  async connect(options: { acquire?: boolean } = {}): Promise<void> {
    await this.search.connect();
    this.rawClient = new Client({ node: this.search.options.url });
    if (options.acquire !== false) {
      this.acquired = await acquireSearchFixture(this.search.options);
    }
  }

  async disconnect(): Promise<void> {
    await this.rawClient?.close();
    await this.acquired?.dispose();
    await this.search.destroy();
  }

  nextCatalogueOptions() {
    const number = ++this.counter;
    return {
      ...this.search.options,
      wallpaperIndex: this.search.index(`wallpapers_${number}`),
      profileIndex: this.search.index(`profiles_${number}`),
      assetColorsIndex: this.search.index(`asset-colors_${number}`),
      assetCapabilitiesIndex: this.search.index(`asset-capabilities_${number}`),
    };
  }

  record(change: ProjectionChange) {
    return Effect.runPromise(this.fixture.project.record(change));
  }

  recordAll(changes: readonly ProjectionChange[]) {
    return (async () => {
      const results = [];
      for (const change of changes) results.push(await this.record(change));
      return results;
    })();
  }

  sweepTombstones() {
    return Effect.runPromise(this.fixture.retention.sweep());
  }

  readWallpaper(id: string) {
    return Effect.runPromise(this.fixture.adapter.read.wallpaper(id));
  }

  searchWallpapers(selection: SearchSelection) {
    return Effect.runPromise(this.fixture.adapter.read.search(selection));
  }

  readProfile(id: string) {
    return Effect.runPromise(this.fixture.adapter.read.profile(id));
  }

  readProfileByHandle(handle: string) {
    return Effect.runPromise(this.fixture.adapter.read.profileByHandle(handle));
  }

  readProfiles(ids: string[]) {
    return Effect.runPromise(this.fixture.adapter.read.profiles(ids));
  }

  searchProfiles(selection: ProfileSearchSelection) {
    return Effect.runPromise(this.fixture.adapter.read.searchProfiles(selection));
  }

  async readSource(index: string, id: string): Promise<Record<string, unknown> | undefined> {
    const { body } = await this.client.mget({ index, body: { ids: [id] } });
    return (body.docs[0] as { _source?: Record<string, unknown> })._source;
  }

  readWallpaperSource(id: string) {
    return this.readSource(this.options.wallpaperIndex, id);
  }

  readAssetSource(assetId: string) {
    return this.readSource(this.options.assetCapabilitiesIndex, assetId);
  }

  refreshIndex(index: string) {
    return this.client.indices.refresh({ index });
  }

  async countColorRecords(assetId: string): Promise<number> {
    await this.refreshIndex(this.options.assetColorsIndex);
    const { body } = await this.client.count({
      index: this.options.assetColorsIndex,
      body: { query: { term: { assetId } } },
    });
    return body.count;
  }

  deleteDocument(index: string, id: string) {
    return this.client.delete({ index, id, refresh: true });
  }

  indexDocument(index: string, id: string, body: Record<string, unknown>) {
    return this.client.index({ index, id, body, refresh: true });
  }

  openBackfillStore(options: OpenSearchGatewayOptions) {
    return TestClock.withLive(Layer.build(openSearchLayer(options))).pipe(
      Effect.map((services) => Context.get(services, BackfillStore))
    );
  }

  refuseBackfillStore(options: OpenSearchGatewayOptions) {
    return Effect.scoped(this.openBackfillStore(options)).pipe(Effect.flip);
  }

  async startFaultyProjectionProxy(
    id: string,
    mode: 'stall' | 'conflict' | 'ambiguous' | 'unavailable'
  ) {
    let writes = 0;
    const dependency = createServer((incoming, outgoing) => {
      const targeted = incoming.method === 'PUT' && incoming.url?.includes(`/_doc/${id}`);
      if (targeted) {
        writes++;
        if (mode === 'stall') return;
        if (mode === 'conflict' || mode === 'unavailable') {
          const status = mode === 'conflict' ? 409 : 503;
          outgoing.writeHead(status, { 'Content-Type': 'application/json' });
          outgoing.end(
            JSON.stringify({
              error: {
                type: mode === 'conflict' ? 'version_conflict_engine_exception' : 'unavailable',
              },
              status,
            })
          );
          return;
        }
      }
      const forwarded = forwardHttpRequest(
        new URL(incoming.url ?? '/', this.options.url),
        { method: incoming.method, headers: incoming.headers },
        (response) => {
          if (targeted && mode === 'ambiguous') {
            response.resume();
            response.once('end', () => {
              outgoing.writeHead(200, { 'Content-Type': 'application/json' });
              outgoing.end(
                JSON.stringify({
                  _index: this.options.wallpaperIndex,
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
    dependency.listen(0, '127.0.0.1');
    await once(dependency, 'listening');
    const address = dependency.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
    const proxied = await acquireSearchFixture({
      ...this.options,
      url: `http://127.0.0.1:${address.port}`,
    });
    return {
      project: proxied.project,
      writes: () => writes,
      async dispose() {
        await proxied.dispose();
        dependency.closeAllConnections();
        await new Promise<void>((resolveClosed, reject) =>
          dependency.close((error) => (error ? reject(error) : resolveClosed()))
        );
      },
    };
  }
}
