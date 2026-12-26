import { it as effectIt } from '@effect/vitest';
import { inspect } from 'node:util';
import { Cause, Effect, Layer, Logger } from 'effect';
import { describe, expect, it } from 'vitest';
import { openSearchLayer } from '../src/adapters/opensearch/index.js';
import { TombstoneStore } from '../src/capabilities/tombstones/index.js';
import {
  json,
  wallpaperMapping,
  withSearchEndpoint,
  withControlledSearch,
} from './helpers/controlled-search.js';
import { drivenAdapterIntegrationTests, drivenAdapterUnitTests } from './helpers/tags.js';

describe('OpenSearch startup configuration', drivenAdapterUnitTests, () => {
  effectIt.live('reports invalid connection configuration as a startup failure', () =>
    Effect.gen(function* () {
      const error = yield* Layer.build(openSearchLayer({ url: 'not-a-url' })).pipe(Effect.flip);
      expect(error._tag).toBe('OpenSearchStartupError');
    })
  );
});

describe('OpenSearch controlled HTTP contracts', drivenAdapterIntegrationTests, () => {
  it.each([
    { label: 'nested utility fields', field: 'utilities', replacement: { type: 'nested' } },
    { label: 'disabled utility indexing', field: 'utilities', replacement: { enabled: false } },
    { label: 'dynamic utility fields', field: 'utilities', replacement: { dynamic: true } },
    {
      label: 'ignored unknown utility fields',
      field: 'utilities',
      replacement: { dynamic: false },
    },
    {
      label: 'a source allowlist dropping measurements and color occurrence metadata',
      field: '_source',
      replacement: {
        includes: ['wallpaperId', 'userId', 'uploadedAt', 'updatedAt'],
      },
    },
    {
      label: 'dynamically indexed measurements',
      field: 'colorSnapshot',
      replacement: { enabled: true },
    },
    {
      label: 'unretrievable wallpaper IDs',
      field: 'wallpaperId',
      replacement: { doc_values: false },
    },
    {
      label: 'unsearchable contributor Profiles',
      field: 'userId',
      replacement: { index: false, doc_values: false },
    },
    {
      label: 'unsearchable color readiness',
      field: 'colorReady',
      replacement: { index: false, doc_values: false },
    },
    { label: 'indexed color occurrence order', field: 'colorOrder', replacement: { index: true } },
    { label: 'incompatible upload timestamps', field: 'uploadedAt', replacement: { type: 'long' } },
    { label: 'incompatible update timestamps', field: 'updatedAt', replacement: { type: 'long' } },
  ])(
    'rejects an existing wallpaper mapping with $label at startup',
    async ({ field, replacement }) => {
      const mapping = wallpaperMapping();
      const supplied = {
        ...mapping,
        ...(field === '_source'
          ? { _source: { ...mapping._source, ...replacement } }
          : {
              properties: {
                ...mapping.properties,
                [field]: { ...mapping.properties[field], ...replacement },
              },
            }),
      };
      await withSearchEndpoint(
        (_request, response) => json(response, { error: 'Unexpected request' }, 500),
        async (options) => {
          const result = await Effect.runPromise(
            Layer.build(openSearchLayer(options)).pipe(Effect.scoped, Effect.result)
          );
          expect(result._tag).toBe('Failure');
          if (result._tag === 'Failure') {
            expect(result.failure.diagnostic).toEqual({
              dependency: 'opensearch',
              operation: 'inspect-index',
              code: 'IncompatibleWallpaperMapping',
              index: 'wallpapers',
              remediation:
                'Use a fresh OPENSEARCH_INDEX with the current wallpaper mapping. Preserve the old index and review the service upgrade guide before rebuilding catalogue data.',
            });
            expect(result.failure.cause).toBeInstanceOf(Error);
          }
        },
        supplied
      );
    }
  );
  it('treats malformed persisted data as unavailable rather than asserting it is a wallpaper', async () => {
    const validAsset = {
      assetId: 'asset_malformed',
      deliverable: true,
      revision: '1',
      snapshot: {
        assetId: 'asset_malformed',
        revision: '1',
        terminal: false,
        nativeCoverage: [{ width: 1600, height: 900 }],
        limits: [],
        capabilities: [
          {
            kind: 'original-only',
            format: 'png',
            motion: 'static',
            range: null,
            gamut: null,
            depth: null,
            alpha: 'opaque',
            coverage: [{ nativeIndex: 0, limitsIndex: null }],
          },
        ],
      },
    };
    let source: Record<string, unknown> = {
      wallpaperId: 'malformed',
      userId: 'malformed',
      asset: { deliverable: true },
    };
    await withControlledSearch(
      (request, response) =>
        json(
          response,
          request.url?.includes('/_search')
            ? {
                timed_out: false,
                _shards: { total: 1, successful: 1, failed: 0 },
                hits: {
                  total: { value: 1, relation: 'eq' },
                  hits: [
                    {
                      _id: 'malformed',
                      _index: 'wallpapers',
                      _source: source,
                      _score: null,
                      sort: ['malformed'],
                    },
                  ],
                },
              }
            : { _source: source }
        ),
      async (adapter) => {
        expect(
          await Effect.runPromise(Effect.flip(adapter.read.wallpaper('malformed')))
        ).toMatchObject({ _tag: 'CatalogueUnavailable', cause: { _tag: 'SchemaError' } });
        expect(
          await Effect.runPromise(
            Effect.flip(adapter.read.search({ profileId: 'malformed', size: 10, sortOrder: 'asc' }))
          )
        ).toMatchObject({ _tag: 'CatalogueUnavailable', cause: { _tag: 'SchemaError' } });
        source = {
          ...source,
          asset: validAsset,
          uploadedAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        };
        expect(
          await Effect.runPromise(
            adapter.read.search({ profileId: 'malformed', size: 10, sortOrder: 'asc' })
          )
        ).toMatchObject({
          total: 1,
          entries: [
            {
              wallpaper: {
                wallpaperId: 'malformed',
                profileId: 'malformed',
                asset: { id: 'asset_malformed' },
              },
              cursor: ['malformed'],
            },
          ],
        });
      }
    );
  });
  it('rejects impossible calendar dates in stored timestamps', async () => {
    let uploadedAt = '';
    await withControlledSearch(
      (_request, response) =>
        json(response, {
          _source: {
            wallpaperId: 'invalid-calendar',
            userId: 'owner',
            asset: {
              assetId: 'asset_invalid',
              deliverable: true,
              revision: '1',
              snapshot: {
                assetId: 'asset_invalid',
                revision: '1',
                terminal: false,
                nativeCoverage: [{ width: 1600, height: 900 }],
                limits: [],
                capabilities: [
                  {
                    kind: 'original-only',
                    format: 'png',
                    motion: 'static',
                    range: null,
                    gamut: null,
                    depth: null,
                    alpha: 'opaque',
                    coverage: [{ nativeIndex: 0, limitsIndex: null }],
                  },
                ],
              },
            },
            uploadedAt,
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        }),
      async (adapter) => {
        for (uploadedAt of [
          '2026-02-30T00:00:00.000Z',
          '1900-02-29T00:00:00Z',
          '2026-04-31T00:00:00Z',
        ]) {
          expect(
            await Effect.runPromise(Effect.flip(adapter.read.wallpaper('invalid-calendar')))
          ).toMatchObject({ _tag: 'CatalogueUnavailable', cause: { _tag: 'SchemaError' } });
        }
      }
    );
  });
  it('aborts interrupted requests and closes in-flight transport work with the layer scope', async () => {
    let stalledRequests = 0;
    let activeRequests = 0;
    let unavailable = false;
    await withControlledSearch(
      (incoming, outgoing) => {
        if (unavailable) {
          outgoing.writeHead(503);
          outgoing.end();
        } else if (incoming.url?.includes('/_doc/stalled')) {
          stalledRequests++;
          activeRequests++;
          outgoing.once('close', () => {
            activeRequests--;
          });
        } else {
          outgoing.writeHead(200);
          outgoing.end();
        }
      },
      async (adapter, dispose) => {
        expect(await Effect.runPromise(adapter.check())).toBe(true);
        unavailable = true;
        expect(await Effect.runPromise(adapter.check())).toBe(false);
        unavailable = false;
        expect(await Effect.runPromise(adapter.check())).toBe(true);
        const aborted = Effect.runPromise(
          adapter.read
            .wallpaper('stalled-timeout')
            .pipe(Effect.timeout('200 millis'), Effect.result)
        );
        await expect.poll(() => stalledRequests).toBe(1);
        expect((await aborted)._tag).toBe('Failure');
        await expect.poll(() => activeRequests).toBe(0);
        const closing = Effect.runPromise(
          adapter.read.wallpaper('stalled-shutdown').pipe(Effect.result)
        );
        await expect.poll(() => stalledRequests).toBe(2);
        await Effect.runPromise(Effect.tryPromise(dispose).pipe(Effect.timeout('2 seconds')));
        const result = await closing;
        expect(result._tag).toBe('Failure');
        if (result._tag === 'Failure')
          expect(result.failure).toMatchObject({
            _tag: 'CatalogueUnavailable',
            cause: { _tag: 'SearchRequestError', cause: { name: 'RequestAbortedError' } },
          });
        await expect.poll(() => activeRequests).toBe(0);
      }
    );
  });
  it('preserves the response error as the cause of typed read and projection failures', async () => {
    await withControlledSearch(
      (_request, response) => json(response, { error: { type: 'unavailable' }, status: 503 }, 503),
      async (adapter) => {
        const underlying = {
          _tag: 'SearchRequestError',
          cause: {
            name: 'ResponseError',
            statusCode: 503,
            errorType: 'unavailable',
            meta: { statusCode: 503, body: { error: { type: 'unavailable' } } },
          },
        };
        expect(await Effect.runPromise(Effect.flip(adapter.read.wallpaper('retry')))).toMatchObject(
          { _tag: 'CatalogueUnavailable', cause: underlying }
        );
        expect(
          await Effect.runPromise(
            Effect.flip(
              adapter.projectionStore.apply({
                _tag: 'WallpaperPublished',
                wallpaperId: 'retry',
                version: 1,
                profileId: 'profile',
                assetId: 'asset-retry',
                sourceId: 'source-retry',
                occurrence: {
                  source: 'wallpaperdb/test',
                  id: 'retry',
                  occurredAt: '2026-01-01T00:00:00.000Z',
                },
              })
            )
          )
        ).toMatchObject({ _tag: 'ProjectionUnavailable', cause: underlying });
      }
    );
  });

  it.each([429, 503])('answers a read that OpenSearch first rejects with %i', async (status) => {
    let requests = 0;
    await withControlledSearch(
      (_request, response) =>
        ++requests <= 3
          ? json(response, { error: { type: 'rejected' }, status }, status)
          : json(response, { found: false }, 404),
      async (adapter) => {
        expect(await Effect.runPromise(adapter.read.wallpaper('missing'))).toBeNull();
        expect(requests).toBe(4);
      }
    );
  });

  it.each([
    { status: 429, attempts: 4 },
    { status: 503, attempts: 4 },
    { status: 400, attempts: 1 },
    { status: 500, attempts: 1 },
    { status: 504, attempts: 1 },
  ])('fails a read after $attempts attempts that all answer $status', async (rejection) => {
    const { status, attempts } = rejection;
    let requests = 0;
    await withControlledSearch(
      (_request, response) => {
        requests++;
        json(response, { error: { type: 'rejected' }, status }, status);
      },
      async (adapter) => {
        expect(await Effect.runPromise(Effect.flip(adapter.read.profile('profile')))).toMatchObject(
          {
            _tag: 'CatalogueUnavailable',
            cause: {
              _tag: 'SearchRequestError',
              cause: { name: 'ResponseError', statusCode: status, errorType: 'rejected' },
            },
          }
        );
        expect(requests).toBe(attempts);
      }
    );
  });

  it.each([429, 503])('sends a write once when OpenSearch rejects it with %i', async (status) => {
    let requests = 0;
    await withControlledSearch(
      (_request, response) => {
        requests++;
        json(response, { error: { type: 'rejected' }, status }, status);
      },
      async (adapter) => {
        const deletion = adapter.projectionStore.apply({
          _tag: 'ProfileDeleted',
          occurrence: {
            source: 'wallpaperdb/test',
            id: 'deletion',
            occurredAt: '2026-01-01T00:00:00.000Z',
          },
          profileId: 'profile',
          version: 2,
        });
        expect(await Effect.runPromise(Effect.flip(deletion))).toMatchObject({
          _tag: 'ProjectionUnavailable',
        });
        expect(requests).toBe(1);
      }
    );
  });

  it('distinguishes a supplied unavailable-index error from an absent catalogue record', async () => {
    let missingIndex = false;
    await withControlledSearch(
      (_request, response) =>
        json(
          response,
          missingIndex
            ? { error: { type: 'index_not_found_exception' }, status: 404 }
            : { found: false },
          404
        ),
      async (adapter) => {
        expect(await Effect.runPromise(adapter.read.wallpaper('missing'))).toBeNull();
        expect(await Effect.runPromise(adapter.read.profile('missing'))).toBeNull();
        missingIndex = true;
        const failures = await Promise.all([
          Effect.runPromise(Effect.flip(adapter.read.wallpaper('missing'))),
          Effect.runPromise(Effect.flip(adapter.read.profile('missing'))),
        ]);
        for (const failure of failures) {
          expect(failure).toMatchObject({
            _tag: 'CatalogueUnavailable',
            cause: {
              _tag: 'SearchRequestError',
              cause: {
                meta: { statusCode: 404, body: { error: { type: 'index_not_found_exception' } } },
              },
            },
          });
        }
      }
    );
  });
  it.each([
    { label: 'timed out', result: { timed_out: true, deleted: 1, failures: [] } },
    {
      label: 'could not remove every tombstone',
      result: {
        timed_out: false,
        deleted: 1,
        failures: [{ id: 'private-profile-id', status: 503 }],
      },
    },
  ])('reports a tombstone removal that $label as unavailable', async ({ result }) => {
    await withSearchEndpoint(
      (_request, response) => json(response, result),
      async (options) => {
        const failure = await Effect.runPromise(
          TombstoneStore.use((store) => store.removeStoredUntil('2026-01-01T00:00:00.000Z')).pipe(
            Effect.flip,
            Effect.provide(openSearchLayer(options))
          )
        );
        expect(failure).toMatchObject({ _tag: 'TombstonesUnavailable' });
        expect(Cause.pretty(Cause.fail(failure))).not.toContain('private-profile-id');
        expect(inspect(failure, { depth: null })).not.toContain('private-profile-id');
      }
    );
  });
  it('logs HTTP status and error type without response reasons when a tombstone sweep fails', async () => {
    const logged: string[] = [];
    await withSearchEndpoint(
      (_request, response) =>
        json(
          response,
          {
            error: {
              type: 'circuit_breaking_exception',
              reason: '[parent] Data too large for secret-doc-id',
            },
            status: 429,
          },
          429
        ),
      async (options) => {
        const failure = await Effect.runPromise(
          TombstoneStore.use((store) => store.removeStoredUntil('2026-01-01T00:00:00.000Z')).pipe(
            Effect.flip,
            Effect.provide(
              Layer.merge(
                openSearchLayer(options),
                Logger.layer([Logger.map(Logger.formatJson, (line) => logged.push(line))])
              )
            )
          )
        );
        expect(failure).toMatchObject({ _tag: 'TombstonesUnavailable' });
        expect(logged.some((line) => line.includes('"statusCode":429'))).toBe(true);
        expect(
          logged.some((line) => line.includes('"errorType":"circuit_breaking_exception"'))
        ).toBe(true);
        expect(logged.join('\n')).not.toContain('secret-doc-id');
      }
    );
  });
  it.each(['mapper_parsing_exception', 'strict_dynamic_mapping_exception'])(
    'translates supplied %s responses into permanent projection rejection',
    async (type) => {
      await withControlledSearch(
        (request, response) =>
          json(
            response,
            request.method === 'GET' ? { found: false } : { error: { type }, status: 400 },
            request.method === 'GET' ? 404 : 400
          ),
        async (adapter) => {
          expect(
            await Effect.runPromise(
              adapter.projectionStore.apply({
                _tag: 'WallpaperPublished',
                wallpaperId: 'rejected',
                version: 1,
                profileId: 'profile',
                assetId: 'asset-rejected',
                sourceId: 'source-rejected',
                occurrence: {
                  source: 'wallpaperdb/test',
                  id: 'rejected',
                  occurredAt: '2026-01-01T00:00:00.000Z',
                },
              })
            )
          ).toEqual({ _tag: 'Rejected' });
        }
      );
    }
  );
});
