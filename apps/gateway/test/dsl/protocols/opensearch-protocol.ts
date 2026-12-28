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
import {
  COLOR_UTILITY_VERSION,
  colorUtilityFields,
  type ProfileSearchSelection,
  type SearchSelection,
} from '../../../src/capabilities/catalogue/index.js';
import type { ProjectionChange } from '../../../src/capabilities/projection/index.js';
import {
  acquireSearchFixture,
  createSearchFixture,
  searchSetupTimeout,
} from '../../search-fixture.js';
import {
  wallpaperMapping,
  withControlledSearch,
  withSearchEndpoint,
  json as writeJsonResponse,
} from './controlled-search.js';
import {
  apply,
  expectAllWritesApplied,
  expectWriteApplied,
  expectWriteSucceeded,
  expectWriteUnavailable,
  expectWriteUnchanged,
  withSearchServer,
} from './search-server.js';

export {
  apply,
  expectAllWritesApplied,
  expectWriteApplied,
  expectWriteSucceeded,
  expectWriteUnavailable,
  expectWriteUnchanged,
  searchSetupTimeout,
  wallpaperMapping,
  withControlledSearch,
  withSearchEndpoint,
  withSearchServer,
  writeJsonResponse,
};

export interface OpenSearchIndexMapping {
  readonly _meta?: Record<string, unknown>;
  readonly _source?: Record<string, unknown>;
  // biome-ignore lint/suspicious/noExplicitAny: OpenSearch mapping property trees are deeply nested and dynamic
  readonly properties: Record<string, any>;
}

export async function flushOpenSearchIndex(url: string, index: string): Promise<void> {
  const client = new Client({ node: url });
  try {
    await client.indices.flush({ index, force: true });
  } finally {
    await client.close();
  }
}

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
      readProfileSource: (id: string) =>
        Effect.promise(async () => {
          const { body } = await client.get({ index: indices.options.profileIndex, id });
          return body._source as Record<string, unknown>;
        }),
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

  refreshWallpaperIndex() {
    return this.refreshIndex(this.options.wallpaperIndex);
  }

  async countColorRecords(assetId: string): Promise<number> {
    await this.refreshIndex(this.options.assetColorsIndex);
    const { body } = await this.client.count({
      index: this.options.assetColorsIndex,
      body: { query: { term: { assetId } } },
    });
    return body.count;
  }

  async findAssetColorRecord(
    assetId: string
  ): Promise<{ id: string; source: Record<string, unknown> } | undefined> {
    await this.refreshIndex(this.options.assetColorsIndex);
    const { body } = await this.client.search({
      index: this.options.assetColorsIndex,
      body: { query: { term: { assetId } } },
    });
    const [hit] = body.hits.hits as Array<{ _id: string; _source?: Record<string, unknown> }>;
    if (!hit) return undefined;
    return { id: hit._id, source: hit._source ?? {} };
  }

  async removeAssetColorRevision(assetId: string): Promise<number> {
    await this.refreshIndex(this.options.assetColorsIndex);
    const { body } = await this.client.updateByQuery({
      index: this.options.assetColorsIndex,
      body: {
        query: { term: { assetId } },
        script: { source: 'ctx._source.measured.remove("revision")' },
      },
      refresh: true,
    });
    return Number(body.updated ?? 0);
  }

  async hasIndexedFieldsOnDeletedWallpaper(wallpaperId: string): Promise<boolean> {
    const { body } = await this.client.search({
      index: this.options.wallpaperIndex,
      body: {
        query: {
          bool: {
            filter: [{ term: { wallpaperId } }],
            should: [
              { exists: { field: 'userId' } },
              { exists: { field: 'colorReady' } },
              { exists: { field: `utilities.${colorUtilityFields[0]}` } },
              { exists: { field: 'asset.assetId' } },
              { exists: { field: 'asset.deliverable' } },
            ],
            minimum_should_match: 1,
          },
        },
      },
    });
    return body.hits.hits.length > 0;
  }

  async readColorUtilityBank(wallpaperId: string): Promise<Record<string, number>> {
    const fields: Record<string, number> = {};
    for (let start = 0; start < colorUtilityFields.length; start += 90) {
      const selected = colorUtilityFields.slice(start, start + 90);
      const { body } = await this.client.search({
        index: this.options.wallpaperIndex,
        body: {
          _source: false,
          query: { term: { wallpaperId } },
          size: 1,
          docvalue_fields: [
            'wallpaperId',
            'colorReady',
            ...selected.map((key) => `utilities.${key}`),
          ],
        },
      });
      const hit = body.hits.hits[0];
      if (
        !hit ||
        hit.fields.wallpaperId?.[0] !== wallpaperId ||
        hit.fields.colorReady?.[0] !== COLOR_UTILITY_VERSION
      ) {
        throw new Error(`Expected complete color utility bank for ${wallpaperId}`);
      }
      for (const key of selected) fields[key] = Math.fround(hit.fields[`utilities.${key}`][0]);
    }
    return fields;
  }

  async executeReferenceColorRanking(
    referenceBody: Record<string, unknown>,
    options: {
      readonly profileId: string;
      readonly rendition: {
        readonly format: string;
        readonly coverage: { readonly minWidth: number; readonly minHeight: number };
      };
    }
  ): Promise<{
    timedOut: boolean;
    failedShards: number;
    hits: Array<{ id: string; score: number }>;
  }> {
    const query = referenceBody.query as {
      bool: { must: unknown[]; should: unknown[]; minimum_should_match: number };
    };
    const filters = [
      { exists: { field: 'userId' } },
      { term: { 'asset.deliverable': true } },
      { term: { userId: options.profileId } },
      {
        nested: {
          path: 'asset.outputs',
          query: {
            bool: {
              filter: [
                { term: { 'asset.outputs.format': options.rendition.format } },
                { range: { 'asset.outputs.width': { gte: options.rendition.coverage.minWidth } } },
                {
                  range: {
                    'asset.outputs.height': { gte: options.rendition.coverage.minHeight },
                  },
                },
              ],
            },
          },
        },
      },
      { term: { colorReady: COLOR_UTILITY_VERSION } },
    ];
    const { body } = await this.client.search({
      index: this.options.wallpaperIndex,
      body: {
        ...referenceBody,
        query: { bool: { ...query.bool, filter: filters } },
      },
    });
    return {
      timedOut: Boolean(body.timed_out),
      failedShards: Number(body._shards.failed),
      hits: body.hits.hits.map((hit: { fields: { wallpaperId: string[] }; _score: number }) => ({
        id: hit.fields.wallpaperId[0],
        score: hit._score,
      })),
    };
  }

  async getIndexMapping(index: string): Promise<OpenSearchIndexMapping> {
    const { body } = await this.client.indices.getMapping({ index });
    return body[index].mappings as OpenSearchIndexMapping;
  }

  createIndex(index: string, body?: Record<string, unknown>) {
    return this.client.indices.create(body ? { index, body } : { index });
  }

  deleteIndex(index: string | readonly string[]) {
    const target = typeof index === 'string' ? index : [...index];
    return this.client.indices.delete({ index: target, ignore_unavailable: true });
  }

  closeIndex(index: string) {
    return this.client.indices.close({ index });
  }

  async createWallpaperIndexWithoutFields(
    targetIndex: string,
    omittedFields: readonly string[]
  ): Promise<Record<string, unknown>> {
    const current = await this.getIndexMapping(this.options.wallpaperIndex);
    const cloned = structuredClone(current);
    const removed: Record<string, unknown> = {};
    for (const field of omittedFields) {
      removed[field] = cloned.properties[field];
      delete cloned.properties[field];
    }
    await this.createIndex(targetIndex, {
      settings: { 'index.mapping.total_fields.limit': 10100 },
      mappings: cloned,
    });
    return removed;
  }

  async createWallpaperIndexWithoutAssetOutputs(
    targetIndex: string
  ): Promise<Record<string, unknown>> {
    const current = await this.getIndexMapping(this.options.wallpaperIndex);
    const cloned = structuredClone(current);
    const outputs = cloned.properties.asset.properties.outputs as Record<string, unknown>;
    delete cloned.properties.asset.properties.outputs;
    await this.createIndex(targetIndex, {
      settings: { 'index.mapping.total_fields.limit': 10100 },
      mappings: cloned,
    });
    return outputs;
  }

  async createWallpaperIndexWithDateFormat(
    targetIndex: string,
    fields: readonly ('uploadedAt' | 'updatedAt')[],
    format: string
  ): Promise<void> {
    const current = await this.getIndexMapping(this.options.wallpaperIndex);
    const cloned = structuredClone(current);
    for (const field of fields) {
      cloned.properties[field].format = format;
    }
    await this.createIndex(targetIndex, {
      settings: { 'index.mapping.total_fields.limit': 10100 },
      mappings: cloned,
    });
  }

  async recreateIndexWithoutMeta(
    index: string,
    settings: Record<string, unknown> = { 'index.mapping.total_fields.limit': 10100 }
  ): Promise<void> {
    const { _meta, ...mappings } = await this.getIndexMapping(index);
    await this.deleteIndex(index);
    await this.createIndex(index, { settings, mappings });
  }

  createLegacyProfileIndex(index: string, variant: 'without-aliases' | 'without-lifetimes') {
    return this.createIndex(index, {
      mappings: {
        properties: {
          id: { type: 'keyword' },
          displayName: { type: 'text' },
          handle: { type: 'keyword' },
          claimGeneration: { type: 'long' },
          biographyMarkdown: { type: 'text', index: false },
          pictureAssetId: { type: 'keyword' },
          version: { type: 'long' },
          createdAt: { type: 'date' },
          updatedAt: { type: 'date' },
          ...(variant === 'without-lifetimes'
            ? {
                aliases: {
                  type: 'nested',
                  properties: {
                    handle: { type: 'keyword' },
                    claimGeneration: { type: 'long' },
                  },
                },
              }
            : {}),
        },
      },
    });
  }

  deleteDocument(index: string, id: string) {
    return this.client.delete({ index, id, refresh: true });
  }

  indexDocument(
    index: string,
    id: string,
    body: Record<string, unknown>,
    options: { refresh?: boolean } = {}
  ) {
    return this.client.index({ index, id, body, refresh: options.refresh ?? true });
  }

  indexWallpaperDocument(
    id: string,
    body: Record<string, unknown>,
    options: { refresh?: boolean } = {}
  ) {
    return this.indexDocument(this.options.wallpaperIndex, id, body, options);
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
