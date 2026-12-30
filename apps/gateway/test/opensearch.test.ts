import { inspect } from 'node:util';
import { Cause } from 'effect';
import { describe, expect, it } from 'vitest';
import { originalOnlyDelivery } from './dsl/domain/assets.js';
import { buildWallpaperPublished } from './dsl/domain/events.js';
import { gatewayDsl } from './dsl/index.js';
import { Tally, within } from './dsl/protocols/change-signal.js';
import { drivenAdapterIntegrationTests, drivenAdapterUnitTests } from './tags.js';

describe('OpenSearch startup configuration', drivenAdapterUnitTests, () => {
  it('reports invalid connection configuration as a startup failure', async () => {
    const failure = await gatewayDsl.openSearch.startupFailure({ url: 'not-a-url' });
    expect(failure._tag).toBe('OpenSearchStartupError');
  });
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
      replacement: { includes: ['wallpaperId', 'userId', 'uploadedAt', 'updatedAt'] },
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
      const mapping = gatewayDsl.openSearch.wallpaperMapping();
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
      await gatewayDsl.openSearch.withControlledEndpoint(
        (_request, response) =>
          gatewayDsl.openSearch.json(response, { error: 'Unexpected request' }, 500),
        async (options) => {
          const failure = await gatewayDsl.openSearch.startupFailure(options);
          expect(failure.diagnostic).toEqual({
            dependency: 'opensearch',
            operation: 'inspect-index',
            code: 'IncompatibleWallpaperMapping',
            index: 'wallpapers',
            remediation:
              'Use a fresh OPENSEARCH_INDEX with the current wallpaper mapping. Preserve the old index and review the service upgrade guide before rebuilding catalogue data.',
          });
          expect(failure.cause).toBeInstanceOf(Error);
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
        ...originalOnlyDelivery,
      },
    };
    let source: Record<string, unknown> = {
      wallpaperId: 'malformed',
      userId: 'malformed',
      asset: { deliverable: true },
    };
    await gatewayDsl.openSearch.withControlledAdapter(
      (request, response) =>
        gatewayDsl.openSearch.json(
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
        const unavailable = { _tag: 'CatalogueUnavailable', cause: { _tag: 'SchemaError' } };
        await expect(adapter.readWallpaper('malformed')).rejects.toMatchObject(unavailable);
        await expect(adapter.searchWallpapers({ profileId: 'malformed' })).rejects.toMatchObject(
          unavailable
        );

        source = {
          ...source,
          asset: validAsset,
          uploadedAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        };
        expect(await adapter.searchWallpapers({ profileId: 'malformed' })).toMatchObject({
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
    await gatewayDsl.openSearch.withControlledAdapter(
      (_request, response) =>
        gatewayDsl.openSearch.json(response, {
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
                ...originalOnlyDelivery,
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
          await expect(adapter.readWallpaper('invalid-calendar')).rejects.toMatchObject({
            _tag: 'CatalogueUnavailable',
            cause: { _tag: 'SchemaError' },
          });
        }
      }
    );
  });

  it('aborts interrupted requests and closes in-flight transport work with the layer scope', async () => {
    const stalled = new Tally('stalled requests');
    const active = new Tally('active requests');
    let unavailable = false;
    await gatewayDsl.openSearch.withControlledAdapter(
      (incoming, outgoing) => {
        if (unavailable) {
          outgoing.writeHead(503);
          outgoing.end();
        } else if (incoming.url?.includes('/_doc/stalled')) {
          active.add();
          stalled.add();
          outgoing.once('close', () => {
            active.add(-1);
          });
        } else {
          outgoing.writeHead(200);
          outgoing.end();
        }
      },
      async (adapter, dispose) => {
        expect(await adapter.isHealthy()).toBe(true);
        unavailable = true;
        expect(await adapter.isHealthy()).toBe(false);
        unavailable = false;
        expect(await adapter.isHealthy()).toBe(true);

        const reader = new AbortController();
        const aborted = adapter.readWallpaper('stalled-abort', { signal: reader.signal });
        await stalled.waitFor(1);
        reader.abort();
        await expect(aborted).rejects.toThrow('interrupted');
        await active.waitFor(0);

        const closing = adapter.readWallpaper('stalled-shutdown');
        await stalled.waitFor(2);
        await Promise.all([
          within(2000, dispose()),
          expect(closing).rejects.toMatchObject({
            _tag: 'CatalogueUnavailable',
            cause: { _tag: 'SearchRequestError', cause: { name: 'RequestAbortedError' } },
          }),
        ]);
        await active.waitFor(0);
      }
    );
  });

  it('preserves the response error as the cause of typed read and projection failures', async () => {
    await gatewayDsl.openSearch.withControlledAdapter(
      (_request, response) =>
        gatewayDsl.openSearch.json(response, { error: { type: 'unavailable' }, status: 503 }, 503),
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
        await expect(adapter.readWallpaper('retry')).rejects.toMatchObject({
          _tag: 'CatalogueUnavailable',
          cause: underlying,
        });
        await expect(
          adapter.apply(
            buildWallpaperPublished('retry', {
              profileId: 'profile',
              source: 'wallpaperdb/test',
              eventId: 'retry',
            })
          )
        ).rejects.toMatchObject({ _tag: 'ProjectionUnavailable', cause: underlying });
      }
    );
  });

  it.each([429, 503])('answers a read that OpenSearch first rejects with %i', async (status) => {
    let requests = 0;
    await gatewayDsl.openSearch.withControlledAdapter(
      (_request, response) =>
        ++requests <= 3
          ? gatewayDsl.openSearch.json(response, { error: { type: 'rejected' }, status }, status)
          : gatewayDsl.openSearch.json(response, { found: false }, 404),
      async (adapter) => {
        expect(await adapter.readWallpaper('missing')).toBeNull();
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
    await gatewayDsl.openSearch.withControlledAdapter(
      (_request, response) => {
        requests++;
        gatewayDsl.openSearch.json(response, { error: { type: 'rejected' }, status }, status);
      },
      async (adapter) => {
        await expect(adapter.readProfile('profile')).rejects.toMatchObject({
          _tag: 'CatalogueUnavailable',
          cause: {
            _tag: 'SearchRequestError',
            cause: { name: 'ResponseError', statusCode: status, errorType: 'rejected' },
          },
        });
        expect(requests).toBe(attempts);
      }
    );
  });

  it.each([429, 503])('sends a write once when OpenSearch rejects it with %i', async (status) => {
    let requests = 0;
    await gatewayDsl.openSearch.withControlledAdapter(
      (_request, response) => {
        requests++;
        gatewayDsl.openSearch.json(response, { error: { type: 'rejected' }, status }, status);
      },
      async (adapter) => {
        const deletion = adapter.apply({
          _tag: 'ProfileDeleted',
          occurrence: {
            source: 'wallpaperdb/test',
            id: 'deletion',
            occurredAt: '2026-01-01T00:00:00.000Z',
          },
          profileId: 'profile',
          version: 2,
        });
        await expect(deletion).rejects.toMatchObject({ _tag: 'ProjectionUnavailable' });
        expect(requests).toBe(1);
      }
    );
  });

  it('distinguishes a supplied unavailable-index error from an absent catalogue record', async () => {
    let missingIndex = false;
    await gatewayDsl.openSearch.withControlledAdapter(
      (_request, response) =>
        gatewayDsl.openSearch.json(
          response,
          missingIndex
            ? { error: { type: 'index_not_found_exception' }, status: 404 }
            : { found: false },
          404
        ),
      async (adapter) => {
        expect(await adapter.readWallpaper('missing')).toBeNull();
        expect(await adapter.readProfile('missing')).toBeNull();
        missingIndex = true;
        const indexMissing = {
          _tag: 'CatalogueUnavailable',
          cause: {
            _tag: 'SearchRequestError',
            cause: {
              meta: { statusCode: 404, body: { error: { type: 'index_not_found_exception' } } },
            },
          },
        };
        await Promise.all([
          expect(adapter.readWallpaper('missing')).rejects.toMatchObject(indexMissing),
          expect(adapter.readProfile('missing')).rejects.toMatchObject(indexMissing),
        ]);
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
    await gatewayDsl.openSearch.withControlledEndpoint(
      (_request, response) => gatewayDsl.openSearch.json(response, result),
      async (options) => {
        const { failure } = await gatewayDsl.openSearch.tombstoneSweepFailure(
          options,
          '2026-01-01T00:00:00.000Z'
        );
        expect(failure).toMatchObject({ _tag: 'ProjectionUnavailable' });
        expect(Cause.pretty(Cause.fail(failure))).not.toContain('private-profile-id');
        expect(inspect(failure, { depth: null })).not.toContain('private-profile-id');
      }
    );
  });
  it('logs HTTP status and error type without response reasons when a tombstone sweep fails', async () => {
    await gatewayDsl.openSearch.withControlledEndpoint(
      (_request, response) =>
        gatewayDsl.openSearch.json(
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
        const { failure, logged } = await gatewayDsl.openSearch.tombstoneSweepFailure(
          options,
          '2026-01-01T00:00:00.000Z'
        );
        expect(failure).toMatchObject({ _tag: 'ProjectionUnavailable' });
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
      await gatewayDsl.openSearch.withControlledAdapter(
        (request, response) =>
          gatewayDsl.openSearch.json(
            response,
            request.method === 'GET' ? { found: false } : { error: { type }, status: 400 },
            request.method === 'GET' ? 404 : 400
          ),
        async (adapter) => {
          expect(
            await adapter.apply(
              buildWallpaperPublished('rejected', {
                profileId: 'profile',
                source: 'wallpaperdb/test',
                eventId: 'rejected',
              })
            )
          ).toEqual({ _tag: 'Rejected', reason: 'invalid-projection' });
        }
      );
    }
  );
});
