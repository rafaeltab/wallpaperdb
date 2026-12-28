import { afterEach, describe, expect, it } from 'vitest';
import { COLOR_FEATURE_NAMES } from '../src/capabilities/catalogue/index.js';
import { gatewayDsl } from './dsl/index.js';
import { sampleGraphqlPage } from './dsl/protocols/graphql-protocol.js';
import { drivingAdapterUnitTests } from './tags.js';

const { graphql } = gatewayDsl;

afterEach(graphql.closeAll);

describe('GraphQL color query driving contract', drivingAdapterUnitTests, () => {
  it('exposes exactly the shared named vocabulary and admits every enum through Catalogue', async () => {
    const gateway = await graphql.withRealCatalogue();

    const schema = await gateway.introspectEnum('ColorTargetName');
    expect(schema.status).toBe(200);
    expect(schema.body).toEqual({
      data: {
        __type: { enumValues: COLOR_FEATURE_NAMES.map((name) => ({ name: name.toUpperCase() })) },
      },
    });

    for (const name of COLOR_FEATURE_NAMES) {
      const response = await gateway.rawSearchWallpapers(
        `sort:{color:{targets:[{name:${name.toUpperCase()}}]}}`
      );
      expect(response.status, name).toBe(200);
      expect(response.body, name).toEqual({ data: { searchWallpapers: { edges: [] } } });
      expect(gateway.catalogueDriver.wallpaperSelections.at(-1)?.color?.targetCount, name).toBe(1);
    }
    expect(gateway.catalogueDriver.wallpaperSelections).toHaveLength(COLOR_FEATURE_NAMES.length);
  });

  it('translates filters, legacy identity, pagination and color targets into the inbound query', async () => {
    const gateway = await graphql.controlled();

    const response = await gateway.rawSearchWallpapers(
      'filter:{profileId:"profile_a",userId:"ignored"},sort:{color:{mode:PROPORTIONS,quality:STRICT,targets:[{color:"#FF0000",percent:20},{name:NEAR_NEUTRAL,percent:0}]}},first:2,after:"cursor"',
      'edges{node{wallpaperId}} pageInfo{hasNextPage hasPreviousPage startCursor endCursor}'
    );

    expect(response.status).toBe(200);
    const data = gateway.expectNoErrors(response);
    expect(gateway.inbound.calls).toEqual([
      {
        operation: 'search',
        input: {
          profileId: 'profile_a',
          color: {
            mode: 'proportions',
            quality: 'strict',
            targets: [
              { color: '#FF0000', percent: 20 },
              { name: 'near_neutral', percent: 0 },
            ],
          },
          first: 2,
          after: 'cursor',
        },
      },
    ]);
    expect(data.searchWallpapers).toEqual({
      edges: [{ node: { wallpaperId: 'wlpr_a' } }],
      pageInfo: sampleGraphqlPage.pageInfo,
    });
  });

  it.each(['', 'mode:null,quality:null,'])(
    'leaves omitted and null color options for the capability defaults: %s',
    async (options) => {
      const gateway = await graphql.controlled();

      const response = await gateway.rawSearchWallpapers(
        `sort:{color:{${options}targets:[{color:"#FF0000",name:null},{name:BLUE,color:null,percent:null}]}}`
      );

      gateway.expectNoErrors(response);
      expect(gateway.inbound.calls[0]).toMatchObject({
        input: {
          color: {
            mode: undefined,
            quality: undefined,
            targets: [
              { color: '#FF0000', name: undefined, percent: undefined },
              { name: 'blue', color: undefined, percent: undefined },
            ],
          },
        },
      });
    }
  );

  it.each([
    ['VIBE', 'RELAXED', 'vibe', 'relaxed'],
    ['VIBE', 'FAVORITE', 'vibe', 'favorite'],
    ['PROPORTIONS', 'STRICT', 'proportions', 'strict'],
  ])(
    'translates mode %s and quality %s without changing targets',
    async (mode, quality, localMode, localQuality) => {
      const gateway = await graphql.controlled();
      const percent = mode === 'PROPORTIONS' ? ',percent:100' : '';

      const response = await gateway.rawSearchWallpapers(
        `sort:{color:{mode:${mode},quality:${quality},targets:[{name:RED${percent}}]}}`
      );

      gateway.expectNoErrors(response);
      expect(gateway.inbound.calls[0]).toMatchObject({
        input: {
          color: {
            mode: localMode,
            quality: localQuality,
            targets: [{ name: 'red', percent: mode === 'PROPORTIONS' ? 100 : undefined }],
          },
        },
      });
    }
  );

  it.each(COLOR_FEATURE_NAMES)('translates the named target %s', async (name) => {
    const gateway = await graphql.controlled();

    const response = await gateway.rawSearchWallpapers(
      `sort:{color:{targets:[{name:${name.toUpperCase()}}]}}`
    );

    gateway.expectNoErrors(response);
    expect(gateway.inbound.calls[0]).toMatchObject({
      input: { color: { targets: [{ name }] } },
    });
  });

  it.each([
    [
      '[{name:RED,percent:0},{name:BLUE,percent:0}]',
      [
        { name: 'red', percent: 0 },
        { name: 'blue', percent: 0 },
      ],
    ],
    [
      '[{name:RED,percent:100},{name:BLUE,percent:100}]',
      [
        { name: 'red', percent: 100 },
        { name: 'blue', percent: 100 },
      ],
    ],
    ['[{name:RED,percent:20}]', [{ name: 'red', percent: 20 }]],
    [
      '[{name:RED,percent:20},{name:RED,percent:20}]',
      [
        { name: 'red', percent: 20 },
        { name: 'red', percent: 20 },
      ],
    ],
  ] as const)(
    'preserves independent proportions, duplicates and partial compositions: %s',
    async (targets, localTargets) => {
      const gateway = await graphql.controlled();

      const response = await gateway.rawSearchWallpapers(
        `sort:{color:{mode:PROPORTIONS,targets:${targets}}}`
      );

      gateway.expectNoErrors(response);
      expect(gateway.inbound.calls).toHaveLength(1);
      expect(gateway.inbound.calls[0]).toMatchObject({
        input: { color: { mode: 'proportions', targets: localTargets } },
      });
    }
  );

  it.each([
    '{colors:[{color:"#FF0000",amount:1}]}',
    '{targets:[{color:"#FF0000",amount:1}]}',
    '{targets:[{color:"#FF0000",spread:0.5}]}',
    '{targets:[{name:UNKNOWN}]}',
    '{targets:[{name:red}]}',
    '{targets:[{name:RED,percent:10.5}]}',
    '{mode:UNKNOWN,targets:[{name:RED}]}',
    '{quality:UNKNOWN,targets:[{name:RED}]}',
    '{targets:null}',
    '{targets:[null]}',
    '{}',
  ])(
    'rejects malformed color protocol inputs before invoking the capability: %s',
    async (color) => {
      const gateway = await graphql.controlled();

      const response = await gateway.rawSearchWallpapers(`sort:{color:${color}}`);

      expect(response.status).toBe(400);
      expect(response.body.errors.length).toBeGreaterThan(0);
      gateway.expectNoInboundCalls();
    }
  );

  it.each([
    { targets: [{ color: 123 }] },
    { targets: [{ name: 'red' }] },
    { targets: [{ color: '#FF0000', percent: 'secret' }] },
    { targets: [{ color: '#FF0000', percent: Number.NaN }] },
    { targets: [{ color: '#FF0000', percent: Number.POSITIVE_INFINITY }] },
    { targets: [{ color: '#FF0000', percent: Number.NEGATIVE_INFINITY }] },
    { targets: [{ color: '#FF0000' }], mode: 'vibe' },
    { targets: [{ color: '#FF0000' }], quality: 'favorite' },
    { targets: null },
    { targets: [null] },
  ])(
    'rejects structurally invalid resolver color arguments without leaking library details: %j',
    async (color) => {
      const gateway = await graphql.controlled();

      await expect(
        gateway.resolvers.Query.searchWallpapers({}, { sort: { color } })
      ).rejects.toMatchObject({
        message: 'Invalid query arguments',
        extensions: { code: 'BAD_USER_INPUT' },
      });
      gateway.expectNoInboundCalls();
    }
  );
});

describe('GraphQL per-target color preferences', drivingAdapterUnitTests, () => {
  it('translates target overrides while preserving query defaults', async () => {
    const gateway = await graphql.controlled();

    const response = await gateway.rawSearchWallpapers(
      'sort:{color:{quality:STRICT,targets:[{color:"#FF0000",mode:VIBE,quality:RELAXED},{name:DARK,mode:PROPORTIONS,percent:0,quality:FAVORITE},{name:RAINBOW,mode:PROPORTIONS,percent:40}]}}'
    );

    gateway.expectNoErrors(response);
    expect(gateway.inbound.calls[0]).toMatchObject({
      input: {
        color: {
          quality: 'strict',
          targets: [
            { color: '#FF0000', mode: 'vibe', quality: 'relaxed' },
            { name: 'dark', mode: 'proportions', percent: 0, quality: 'favorite' },
            { name: 'rainbow', mode: 'proportions', percent: 40 },
          ],
        },
      },
    });
  });
});
