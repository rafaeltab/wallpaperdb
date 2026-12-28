import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { gatewayDsl, gatewayEnvironment } from './dsl/index.js';
import { drivingAdapterUnitTests } from './tags.js';

const { http } = gatewayDsl;

const defaultQuery =
  '{searchWallpapers(first:10){edges{node{wallpaperId asset{url capabilities{kind format range gamut}}}}}}';

const nestedQueries = [
  `{
    searchWallpapers(first:10) {
      edges { node { profile { wallpapers(first:10) {
        edges { node { profile { wallpapers(first:10) {
          edges { node { wallpaperId } }
        } } } }
      } } } }
    }
  }`,
  `{
    searchWallpapers(first: 10) { ...P1 }
  }
  fragment P1 on WallpaperConnection {
    edges { node { profile { wallpapers(first: 10) { ...P2 } } } }
  }
  fragment P2 on WallpaperConnection {
    edges { node { profile { wallpapers(first: 10) { ...P3 } } } }
  }
  fragment P3 on WallpaperConnection {
    edges { node { wallpaperId } }
  }`,
];

afterEach(http.closeAll);

describe('GraphQL query depth, complexity, and breadth limits', drivingAdapterUnitTests, () => {
  it.each(['', ',first:null', ',first:10'])(
    'rejects nested Profile discovery amplification: %s',
    async (args) => {
      const catalogue = http.observedCatalogue();
      const gateway = await http.security(
        { graphqlMaxDepth: 10, graphqlMaxComplexity: 1000 },
        { catalogue }
      );
      const response = await gateway.query(
        `{
          searchProfiles(query:"sky"${args}) {edges{node{...Contributions}}}
        } fragment Contributions on Profile {wallpapers{edges{node{wallpaperId}}}}`
      );
      expect(response.json().errors?.[0].extensions.code).toBe('COMPLEXITY_LIMIT_EXCEEDED');
      expect(catalogue.calls).toEqual([]);
    }
  );

  it.each([10, 50])(
    'admits the shipped Profile discovery selection with %i results',
    async (first) => {
      const catalogue = http.observedCatalogue();
      const gateway = await http.security({}, { catalogue });
      const response = await gateway.query(
        `query SearchProfiles($query:String!,$first:Int,$after:String) {
          searchProfiles(query:$query,first:$first,after:$after) {
            edges {node{id version handle displayName picture{id} canonicalPath}}
            pageInfo {hasNextPage hasPreviousPage startCursor endCursor}
          }
        }`,
        { variables: { query: 'sky', first } }
      );
      expect(response.json().errors).toBeUndefined();
      expect(catalogue.calls).toEqual(['searchProfiles']);
    }
  );

  it('admits the shipped Handle resolution selection under the default depth budget', async () => {
    const catalogue = http.observedCatalogue();
    const gateway = await http.security({}, { catalogue });
    const response = await gateway.query(
      `query GetProfileByHandle($handle:String!){
        profileByHandle(handle:$handle){requestedHandle isAlias canonicalHandle profile{
          id version handle displayName biographyMarkdown picture{id} canonicalPath
        }}
      }`,
      { variables: { handle: 'sky' } }
    );
    expect(response.json().errors).toBeUndefined();
    expect(catalogue.calls).toEqual(['profileByHandle']);
  });

  it('rejects queries over the depth limit', async () => {
    const gateway = await http.security({ graphqlMaxDepth: 4 });
    expect((await gateway.query(defaultQuery)).json().errors).toBeDefined();
  });

  it('admits the shipped 20-wallpaper browse query under the production default budget', async () => {
    const catalogue = http.observedCatalogue();
    const config = loadConfig({
      ...gatewayEnvironment,
      NODE_ENV: 'production',
      TRUSTED_PROXIES: '10.0.0.1',
    });
    const gateway = await http.security(config, { catalogue });
    const text = `query($filter:WallpaperFilter,$sort:WallpaperSort,$first:Int,$after:String) {
      searchWallpapers(filter:$filter,sort:$sort,first:$first,after:$after) {
        edges {node {
          wallpaperId profileId uploadedAt updatedAt
          asset {url capabilities {kind format range gamut coverage {width height}}}
        }}
        pageInfo {hasNextPage hasPreviousPage startCursor endCursor}
      }
    }`;
    expect((await gateway.query(text, { variables: { first: 20 } })).json().errors).toBeUndefined();
    expect(catalogue.calls).toEqual(['search']);
    catalogue.resetCalls();

    expect((await gateway.query(nestedQueries[1])).json().errors).toBeDefined();
    expect(catalogue.calls).toEqual([]);

    const strict = await http.security({ ...config, graphqlMaxComplexity: 1065 }, { catalogue });
    expect(
      (await strict.query(text, { variables: { first: 20 } })).json().errors?.[0].extensions
    ).toEqual({
      code: 'COMPLEXITY_LIMIT_EXCEEDED',
      complexity: 1066,
      maxComplexity: 1065,
    });
    expect(catalogue.calls).toEqual([]);
  });

  it.each(nestedQueries)(
    'rejects nested page expansion before catalogue work: %s',
    async (text) => {
      const catalogue = http.observedCatalogue();
      const gateway = await http.security({}, { catalogue });
      expect((await gateway.query(text)).json().errors).toBeDefined();
      expect(catalogue.calls).toEqual([]);
    }
  );

  it.each(nestedQueries)('applies depth limits through fragment boundaries: %s', async (text) => {
    const catalogue = http.observedCatalogue();
    const gateway = await http.security({ graphqlMaxComplexity: 100_000 }, { catalogue });
    expect((await gateway.query(text)).json().errors?.[0].extensions.code).toBe(
      'DEPTH_LIMIT_EXCEEDED'
    );
    expect(catalogue.calls).toEqual([]);
  });

  it.each(nestedQueries)('multiplies descendant costs by each parent page: %s', async (text) => {
    const catalogue = http.observedCatalogue();
    const gateway = await http.security({ graphqlMaxDepth: 20 }, { catalogue });
    expect((await gateway.query(text)).json().errors?.[0].extensions.code).toBe(
      'COMPLEXITY_LIMIT_EXCEEDED'
    );
    expect(catalogue.calls).toEqual([]);
  });

  it('charges a reused fragment at each different parent position', async () => {
    const catalogue = http.observedCatalogue();
    const gateway = await http.security({ graphqlMaxComplexity: 75 }, { catalogue });
    const response = await gateway.query(
      `{ a:profile(id:"profile_a"){...Page} b:profile(id:"profile_b"){...Page} }
      fragment Page on Profile {wallpapers(first:3){edges{node{wallpaperId}}}}`
    );
    expect(response.json().errors?.[0].extensions.code).toBe('COMPLEXITY_LIMIT_EXCEEDED');
    expect(catalogue.calls).toEqual([]);
  });

  it('counts reused aliases at each different parent position', async () => {
    const catalogue = http.observedCatalogue();
    const gateway = await http.security({ graphqlMaxAliases: 3 }, { catalogue });
    const response = await gateway.query(
      `{ a:profile(id:"profile_a"){...ProfileName} b:profile(id:"profile_b"){...ProfileName} }
      fragment ProfileName on Profile {name:handle}`
    );
    expect(response.json().errors?.[0].extensions).toMatchObject({
      code: 'BREADTH_LIMIT_EXCEEDED',
      aliases: 4,
    });
    expect(catalogue.calls).toEqual([]);
  });

  it.each([14, 15])(
    'merges repeated response fields and unions their children at cost %i',
    async (limit) => {
      const catalogue = http.observedCatalogue();
      const gateway = await http.security(
        { graphqlMaxComplexity: limit, graphqlMaxAliases: 1 },
        { catalogue }
      );
      const response = await gateway.query(
        `{ profile(id:"profile_a"){...Page ...Page ...More} }
        fragment Page on Profile {page:wallpapers(first:1){edges{node{wallpaperId}}}}
        fragment More on Profile {page:wallpapers(first:1){edges{node{profileId}}}}`
      );
      if (limit === 15) {
        expect(response.json().errors).toBeUndefined();
        expect(catalogue.calls).toEqual(['profile']);
      } else {
        expect(response.json().errors?.[0].extensions.code).toBe('COMPLEXITY_LIMIT_EXCEEDED');
        expect(catalogue.calls).toEqual([]);
      }
    }
  );

  it.each([
    {
      placement: 'field',
      selection: 'searchWallpapers(first:100) @include(if:$include){edges{node{wallpaperId}}}',
      fragment: '',
    },
    {
      placement: 'spread',
      selection: '...Expensive @include(if:$include)',
      fragment:
        'fragment Expensive on Query {searchWallpapers(first:100){edges{node{wallpaperId}}}}',
    },
    {
      placement: 'inline fragment',
      selection:
        '... on Query @include(if:$include){searchWallpapers(first:100){edges{node{wallpaperId}}}}',
      fragment: '',
    },
  ])('honors coerced directives on a $placement', async ({ selection, fragment }) => {
    const catalogue = http.observedCatalogue();
    const gateway = await http.security({ graphqlMaxComplexity: 10 }, { catalogue });
    const text = `query($include:Boolean=false){profile(id:"profile_a"){id} ${selection}} ${fragment}`;
    expect((await gateway.query(text)).json().errors).toBeUndefined();
    expect(catalogue.calls).toEqual(['profile']);
    catalogue.resetCalls();
    expect(
      (await gateway.query(text, { variables: { include: true } })).json().errors?.[0].extensions
        .code
    ).toBe('COMPLEXITY_LIMIT_EXCEEDED');
    expect(catalogue.calls).toEqual([]);
  });

  it('gives skip precedence over include and does not count skipped depth or aliases', async () => {
    const catalogue = http.observedCatalogue();
    const gateway = await http.security(
      { graphqlMaxDepth: 2, graphqlMaxAliases: 1, graphqlMaxComplexity: 2 },
      { catalogue }
    );
    const response = await gateway.query(
      `{
        profile(id:"profile_a"){id}
        ... on Query @skip(if:true) @include(if:true) {
          a:searchWallpapers{edges{node{wallpaperId}}}
          b:searchWallpapers{edges{node{wallpaperId}}}
        }
      }`
    );
    expect(response.json().errors).toBeUndefined();
    expect(catalogue.calls).toEqual(['profile']);
  });

  it('limits depth only for the selected operation', async () => {
    const catalogue = http.observedCatalogue();
    const gateway = await http.security({}, { catalogue });
    const text = `query Small{profile(id:"profile_a"){id}} query Large${nestedQueries[0]}`;
    expect((await gateway.query(text, { operationName: 'Small' })).json().errors).toBeUndefined();
    expect(catalogue.calls).toEqual(['profile']);
    catalogue.resetCalls();
    expect((await gateway.query(text, { operationName: 'Large' })).json().errors).toBeDefined();
    expect(catalogue.calls).toEqual([]);
  });

  it('collects a diamond fragment graph without expanding repeated selections', async () => {
    const catalogue = http.observedCatalogue();
    const gateway = await http.security(
      { graphqlMaxDepth: 2, graphqlMaxComplexity: 2 },
      { catalogue }
    );
    const fragments = Array.from(
      { length: 40 },
      (_, i) => `fragment F${i} on Profile {${i === 39 ? 'id' : `...F${i + 1} ...F${i + 1}`}}`
    ).join('\n');
    const response = await gateway.query(`{profile(id:"profile_a"){...F0}} ${fragments}`);
    expect(response.json().errors).toBeUndefined();
    expect(catalogue.calls).toEqual(['profile']);
  });

  it('stops costing a branching fragment graph as soon as its work budget is exceeded', async () => {
    const catalogue = http.observedCatalogue();
    const gateway = await http.security(
      { graphqlMaxDepth: 500, graphqlMaxAliases: 1000 },
      { catalogue }
    );
    const fragments = Array.from({ length: 40 }, (_, i) => {
      const child = i === 39 ? 'id' : `...F${i + 1}`;
      return `fragment F${i} on Profile {
        a:wallpapers(first:1){edges{node{profile{${child}}}}}
        b:wallpapers(first:1){edges{node{profile{${child}}}}}
      }`;
    }).join('\n');
    const response = await gateway.query(`{profile(id:"profile_a"){...F0}} ${fragments}`);
    expect(response.json().errors?.[0].extensions.code).toBe('COMPLEXITY_LIMIT_EXCEEDED');
    expect(catalogue.calls).toEqual([]);
  });

  it('does not add depth for inline fragments or multiply connection metadata by page size', async () => {
    const catalogue = http.observedCatalogue();
    const gateway = await http.security(
      { graphqlMaxDepth: 3, graphqlMaxComplexity: 102 },
      { catalogue }
    );
    const response = await gateway.query(
      `{
        ... { ... on Query {
          searchWallpapers(first:10) { ... on WallpaperConnection {pageInfo{hasNextPage}} }
        } }
      }`
    );
    expect(response.json().errors).toBeUndefined();
    expect(catalogue.calls).toEqual(['search']);
  });

  it('counts unique fields and aliases independently', async () => {
    const gateway = await http.security({ graphqlMaxAliases: 1 });
    const aliases = await gateway.query(
      '{ a:getWallpaper(wallpaperId:"wlpr_a"){wallpaperId} b:getWallpaper(wallpaperId:"wlpr_b"){wallpaperId} }'
    );
    expect(aliases.json().errors[0].extensions.code).toBe('BREADTH_LIMIT_EXCEEDED');
    const narrow = await http.security({ graphqlMaxUniqueFields: 1 });
    expect((await narrow.query(defaultQuery)).json().errors[0].message).toContain('unique fields');
  });
});
