import { describe, expect, it } from 'vitest';
import { buildProfile } from './dsl/domain/catalogue.js';
import { GraphqlCatalogueQueries } from './dsl/drivers/graphql-queries.js';
import { gatewayDsl } from './dsl/index.js';
import { createTestHttpApp, httpConfig } from './dsl/protocols/http-fixture.js';
import { functionalDetailTests } from './tags.js';

describe('GraphQL catalogue queries', functionalDetailTests, () => {
  async function recordRequests() {
    const { driver } = await gatewayDsl.catalogue.overGraphql();
    const requests: string[] = [];
    const queries = new GraphqlCatalogueQueries(async (query, variables) => {
      requests.push(query);
      const response = await driver.app.inject({
        method: 'POST',
        url: '/graphql',
        payload: { query, variables },
      });
      return { status: response.statusCode, body: response.json() };
    });
    return { backing: driver.backing, queries, requests };
  }

  it('reads a batch of Profiles in one request, in the order of their IDs', async () => {
    const { backing, queries, requests } = await recordRequests();
    backing.storeProfile(buildProfile('first'));
    backing.storeProfile(buildProfile('second'));

    expect(await queries.getProfiles(['second', 'missing', 'first', 'second'])).toMatchObject({
      _tag: 'Ok',
      value: [{ id: 'second' }, null, { id: 'first' }, { id: 'second' }],
    });
    expect(requests).toHaveLength(1);
  });

  it('chunks a Profile batch above the GraphQL alias limit across requests in order', async () => {
    const backing = await gatewayDsl.catalogue.inProcess();
    const app = await createTestHttpApp(httpConfig, { catalogue: backing.driver.catalogue });
    try {
      const requests: string[] = [];
      const queries = new GraphqlCatalogueQueries(async (query, variables) => {
        requests.push(query);
        const response = await app.inject({
          method: 'POST',
          url: '/graphql',
          payload: { query, variables },
        });
        return { status: response.statusCode, body: response.json() };
      });
      const ids = Array.from({ length: 21 }, (_, index) => `p${index}`);
      for (const id of ids) {
        if (id !== 'p10') backing.driver.storeProfile(buildProfile(id));
      }

      const outcome = await queries.getProfiles(ids);

      expect(outcome._tag).toBe('Ok');
      if (outcome._tag !== 'Ok') return;
      expect(outcome.value.map((profile) => profile?.id ?? null)).toEqual(
        ids.map((id) => (id === 'p10' ? null : id))
      );
      expect(requests).toHaveLength(2);
    } finally {
      await app.close();
    }
  });

  it('answers an empty batch without a request', async () => {
    const { queries, requests } = await recordRequests();

    expect(await queries.getProfiles([])).toEqual({ _tag: 'Ok', value: [] });
    expect(requests).toEqual([]);
  });

  it('reports an outage while it reads a batch', async () => {
    const { backing, queries } = await recordRequests();
    backing.simulateOutage();

    expect(await queries.getProfiles(['first', 'second'])).toMatchObject({ _tag: 'Unavailable' });
  });

  it('leaves out the claims that GraphQL does not expose', async () => {
    const { backing, queries } = await recordRequests();
    const { claimGeneration, aliases, ...exposed } = buildProfile('artist', 'artist', {
      claimGeneration: 7,
      aliases: [{ handle: 'former', claimGeneration: 6 }],
    });
    backing.storeProfile({ ...exposed, claimGeneration, aliases });

    expect(await queries.getProfile('artist')).toStrictEqual({ _tag: 'Ok', value: exposed });
  });

  it('rejects a non-200 HTTP response instead of decoding it', async () => {
    const queries = new GraphqlCatalogueQueries(async () => ({
      status: 500,
      body: { errors: [{ message: 'outage', extensions: { code: 'SERVICE_UNAVAILABLE' } }] },
    }));

    await expect(queries.getProfile('artist')).rejects.toThrow('HTTP 500');
  });

  it('rejects a response that omits the requested root field instead of treating it as null', async () => {
    const queries = new GraphqlCatalogueQueries(async () => ({
      status: 200,
      body: { data: {} },
    }));

    await expect(queries.getProfile('artist')).rejects.toThrow('omitted field "profile"');
  });

  it('does not mask an unexpected GraphQL error behind SERVICE_UNAVAILABLE', async () => {
    const queries = new GraphqlCatalogueQueries(async () => ({
      status: 200,
      body: {
        data: null,
        errors: [
          { message: 'outage', extensions: { code: 'SERVICE_UNAVAILABLE' } },
          { message: 'boom', extensions: { code: 'INTERNAL_SERVER_ERROR' } },
        ],
      },
    }));

    await expect(queries.getProfiles(['first', 'second'])).rejects.toThrow('boom');
  });

  it('rejects mixed classified GraphQL search rejections instead of silently picking the first', async () => {
    const queries = new GraphqlCatalogueQueries(async () => ({
      status: 200,
      body: {
        data: null,
        errors: [
          { message: 'bad cursor', extensions: { code: 'INVALID_CURSOR' } },
          { message: 'bad input', extensions: { code: 'BAD_USER_INPUT' } },
        ],
      },
    }));

    await expect(queries.browseWallpapers()).rejects.toThrow('mixed errors');
  });

  function wallpaperResponseWithDepth(depth: unknown) {
    return {
      status: 200,
      body: {
        data: {
          getWallpaper: {
            wallpaperId: 'wlpr_a',
            profileId: 'owner',
            uploadedAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
            asset: {
              id: 'asset_a',
              capabilities: [
                {
                  kind: 'QUALIFIED',
                  format: 'AVIF',
                  motion: 'STATIC',
                  range: 'HDR',
                  gamut: 'REC2020',
                  alpha: 'OPAQUE',
                  depth,
                  coverage: [{ width: 1600, height: 900, limits: null }],
                },
              ],
            },
          },
        },
      },
    };
  }

  it.each([
    {
      label: 'SINGLE',
      raw: { kind: 'SINGLE', bits: 10, baseBits: null, mapBits: null },
      decoded: { kind: 'single', bits: 10 },
    },
    {
      label: 'GAIN_MAP',
      raw: { kind: 'GAIN_MAP', bits: null, baseBits: 8, mapBits: 10 },
      decoded: { kind: 'gain-map', baseBits: 8, mapBits: 10 },
    },
  ])('decodes valid $label Asset depth values accurately', async ({ raw, decoded }) => {
    const queries = new GraphqlCatalogueQueries(async () => wallpaperResponseWithDepth(raw));

    const outcome = await queries.getWallpaper('wlpr_a');

    expect(outcome).toMatchObject({
      _tag: 'Ok',
      value: { asset: { capabilities: [{ depth: decoded }] } },
    });
  });

  it.each([
    {
      label: 'SINGLE missing bits',
      depth: { kind: 'SINGLE', bits: null, baseBits: null, mapBits: null },
      field: 'bits',
    },
    {
      label: 'GAIN_MAP missing baseBits',
      depth: { kind: 'GAIN_MAP', bits: null, baseBits: null, mapBits: 10 },
      field: 'baseBits',
    },
    {
      label: 'GAIN_MAP missing mapBits',
      depth: { kind: 'GAIN_MAP', bits: null, baseBits: 8, mapBits: null },
      field: 'mapBits',
    },
  ])('fails decoding when Asset depth is $label', async ({ depth, field }) => {
    const queries = new GraphqlCatalogueQueries(async () => wallpaperResponseWithDepth(depth));

    await expect(queries.getWallpaper('wlpr_a')).rejects.toThrow(field);
  });

  it.each([
    { label: 'repeating a cursor', cursors: ['same', 'same'], ids: ['w1', 'w2'] },
    { label: 'repeating rows under fresh cursors', cursors: ['c1', 'c2'], ids: ['w1', 'w1'] },
  ])(
    'fails fast when GraphQL wallpaper pagination does not advance by $label',
    async ({ cursors, ids }) => {
      let page = 0;
      const queries = new GraphqlCatalogueQueries(async () => {
        const index = page++;
        if (page > 4) throw new Error('pagination loop kept repeating');
        const cursor = cursors[index] ?? 'extra';
        const wallpaperId = ids[index] ?? 'extra';
        return {
          status: 200,
          body: {
            data: {
              searchWallpapers: {
                edges: [{ node: { wallpaperId, profileId: 'owner', profile: null } }],
                pageInfo: {
                  hasNextPage: true,
                  hasPreviousPage: index > 0,
                  startCursor: cursor,
                  endCursor: cursor,
                },
              },
            },
          },
        };
      });

      await expect(queries.browseWallpapersWithProfiles()).rejects.toThrow('did not advance');
    }
  );

  it('rejects a GraphQL page that reports hasNextPage without an endCursor', async () => {
    const queries = new GraphqlCatalogueQueries(async () => ({
      status: 200,
      body: {
        data: {
          searchWallpapers: {
            edges: [{ node: { wallpaperId: 'w1', profileId: 'owner', profile: null } }],
            pageInfo: {
              hasNextPage: true,
              hasPreviousPage: false,
              startCursor: null,
              endCursor: null,
            },
          },
        },
      },
    }));

    await expect(queries.browseWallpapersWithProfiles()).rejects.toThrow(
      'hasNextPage without an endCursor'
    );
  });

  it('follows advancing GraphQL wallpaper pages to completion', async () => {
    const pages = [
      { wallpaperId: 'w1', endCursor: 'c1', hasNextPage: true },
      { wallpaperId: 'w2', endCursor: 'c2', hasNextPage: false },
    ];
    let page = 0;
    const queries = new GraphqlCatalogueQueries(async () => {
      const current = pages[page++];
      if (!current) throw new Error('unexpected extra page');
      return {
        status: 200,
        body: {
          data: {
            searchWallpapers: {
              edges: [
                { node: { wallpaperId: current.wallpaperId, profileId: 'owner', profile: null } },
              ],
              pageInfo: {
                hasNextPage: current.hasNextPage,
                hasPreviousPage: page > 1,
                startCursor: current.endCursor,
                endCursor: current.endCursor,
              },
            },
          },
        },
      };
    });

    expect(await queries.browseWallpapersWithProfiles()).toEqual({
      _tag: 'Ok',
      value: [
        { wallpaperId: 'w1', profileId: 'owner', profile: null },
        { wallpaperId: 'w2', profileId: 'owner', profile: null },
      ],
    });
  });
});
