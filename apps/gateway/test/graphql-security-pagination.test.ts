import { afterEach, describe, expect, it } from 'vitest';
import { gatewayDsl } from './dsl/index.js';
import { drivingAdapterUnitTests } from './tags.js';

const { http } = gatewayDsl;

afterEach(http.closeAll);

describe('GraphQL pagination pricing and operation selection', drivingAdapterUnitTests, () => {
  it.each([
    { args: 'first:20', definition: '', variables: undefined, size: 20 },
    { args: 'first:$size', definition: '($size:Int=20)', variables: undefined, size: 20 },
    { args: 'first:$size', definition: '($size:Int)', variables: { size: 20 }, size: 20 },
    { args: 'first:null', definition: '', variables: undefined, size: 10 },
    { args: '', definition: '', variables: undefined, size: 10 },
  ])(
    'prices resolved Profile discovery page sizes before catalogue access: $args',
    async ({ args, definition, variables, size }) => {
      const catalogue = http.observedCatalogue();
      const complexity = size * 12 + 1;
      const gateway = await http.security({ graphqlMaxComplexity: complexity - 1 }, { catalogue });
      const text = `query${definition}{searchProfiles(query:"sky"${args ? `,${args}` : ''}){edges{node{id}}}}`;
      expect(
        (await gateway.query(text, { variables })).json().errors?.[0].extensions
      ).toMatchObject({
        code: 'COMPLEXITY_LIMIT_EXCEEDED',
        complexity,
      });
      expect(catalogue.calls).toEqual([]);
    }
  );

  it.each([0, -1, 51])(
    'rejects unsupported Profile discovery page size %i before catalogue access',
    async (first) => {
      const catalogue = http.observedCatalogue();
      const gateway = await http.security({}, { catalogue });
      const response = await gateway.query(
        'query($first:Int){searchProfiles(query:"sky",first:$first){edges{node{id}}}}',
        { variables: { first } }
      );
      expect(response.json().errors?.[0].extensions.code).toBe('BAD_USER_INPUT');
      expect(catalogue.calls).toEqual([]);
    }
  );

  it('prices Profile wallpaper reads and literal/variable first and last arguments', async () => {
    const gateway = await http.security({ graphqlMaxComplexity: 1000 });
    const expensive = await gateway.query(
      '{ profile(id:"user_a") { wallpapers(first:100) { edges { node { wallpaperId } } } } }'
    );
    expect(expensive.json().errors[0].extensions.code).toBe('COMPLEXITY_LIMIT_EXCEEDED');
    const variable = await gateway.query(
      'query($size:Int){searchWallpapers(last:$size){edges{node{wallpaperId}}}}',
      { variables: { size: 100 } }
    );
    expect(variable.json().errors[0].extensions.code).toBe('COMPLEXITY_LIMIT_EXCEEDED');
    expect(
      (await gateway.query('{getWallpaper(wallpaperId:"wlpr_a"){wallpaperId}}')).json().errors
    ).toBeUndefined();
  });

  describe.each(['searchWallpapers', 'Profile.wallpapers'])(
    'effective pagination for %s',
    (field) => {
      it.each([
        { label: 'literal first', args: '(first:80)', size: 80 },
        { label: 'literal last', args: '(last:80)', size: 80 },
        {
          label: 'supplied first variable',
          definition: '($size:Int)',
          args: '(first:$size)',
          variables: { size: 80 },
          size: 80,
        },
        {
          label: 'default first variable',
          definition: '($size:Int=80)',
          args: '(first:$size)',
          size: 80,
        },
        {
          label: 'supplied last variable',
          definition: '($size:Int)',
          args: '(last:$size)',
          variables: { size: 80 },
          size: 80,
        },
        {
          label: 'default last variable',
          definition: '($size:Int=80)',
          args: '(last:$size)',
          size: 80,
        },
        { label: 'null first with last', args: '(first:null,last:80)', size: 80 },
        {
          label: 'omitted first variable with last',
          definition: '($first:Int)',
          args: '(first:$first,last:80)',
          size: 80,
        },
        { label: 'omitted pagination', args: '', size: 10 },
        { label: 'null pagination', args: '(first:null,last:null)', size: 10 },
        { label: 'first precedence', args: '(first:2,last:80)', size: 2 },
      ])(
        'prices $label before allowing catalogue work',
        async ({ definition = '', args, variables, size }) => {
          const catalogue = http.observedCatalogue();
          const complexity = size * 12 + (field === 'searchWallpapers' ? 1 : 2);
          const gateway = await http.security(
            { graphqlMaxComplexity: complexity - 1 },
            { catalogue }
          );
          const selection =
            field === 'searchWallpapers'
              ? `searchWallpapers${args}{edges{node{wallpaperId}}}`
              : `profile(id:"profile_a"){wallpapers${args}{edges{node{wallpaperId}}}}`;
          const response = await gateway.query(`query${definition}{${selection}}`, {
            variables,
          });
          expect(response.json().errors?.[0].extensions).toMatchObject({
            code: 'COMPLEXITY_LIMIT_EXCEEDED',
            complexity,
          });
          expect(catalogue.calls).toEqual([]);
        }
      );
    }
  );

  it('prices only the selected named operation and its referenced fragments', async () => {
    const catalogue = http.observedCatalogue();
    const gateway = await http.security({ graphqlMaxComplexity: 500 }, { catalogue });
    const text = `
      query Small($size:Int=2){searchWallpapers(first:$size){...Page}}
      query Large($size:Int=80){profile(id:"profile_a"){...LargePage}}
      fragment Page on WallpaperConnection {edges{node{wallpaperId}}}
      fragment LargePage on Profile {wallpapers(first:$size){...Page}}
    `;
    expect((await gateway.query(text, { operationName: 'Small' })).json().errors).toBeUndefined();
    expect(catalogue.calls).toEqual(['search']);
    catalogue.resetCalls();
    expect(
      (await gateway.query(text, { operationName: 'Large' })).json().errors?.[0].extensions.code
    ).toBe('COMPLEXITY_LIMIT_EXCEEDED');
    expect(catalogue.calls).toEqual([]);
  });

  it('uses the selected operation and its variable defaults for GraphQL GET', async () => {
    const catalogue = http.observedCatalogue();
    const gateway = await http.security({ graphqlMaxComplexity: 500 }, { catalogue });
    const text =
      'query Small($size:Int=2){searchWallpapers(first:$size){edges{node{wallpaperId}}}} query Large($size:Int=80){searchWallpapers(first:$size){edges{node{wallpaperId}}}}';
    expect(
      (await gateway.getGraphql({ query: text, operationName: 'Small' })).json().errors
    ).toBeUndefined();
    expect(catalogue.calls).toEqual(['search']);
    catalogue.resetCalls();
    expect(
      (await gateway.getGraphql({ query: text, operationName: 'Large' })).json().errors?.[0]
        .extensions.code
    ).toBe('COMPLEXITY_LIMIT_EXCEEDED');
    expect(catalogue.calls).toEqual([]);
  });

  it.each([undefined, { size: '80' }, { size: 1.5 }, { size: null }])(
    'preserves invalid variable errors without execution: %j',
    async (variables) => {
      const catalogue = http.observedCatalogue();
      const gateway = await http.security({}, { catalogue });
      const response = await gateway.query(
        'query($size:Int!){searchWallpapers(first:$size){edges{node{wallpaperId}}}}',
        { variables }
      );
      expect(response.json().errors?.[0].message).toContain('Variable "$size"');
      expect(response.body).not.toContain('INTERNAL_SERVER_ERROR');
      expect(catalogue.calls).toEqual([]);
    }
  );

  it.each([101, 50_000])('rejects an unsupported page size %i before execution', async (size) => {
    const catalogue = http.observedCatalogue();
    const gateway = await http.security({}, { catalogue });
    const response = await gateway.query(
      'query($size:Int!){searchWallpapers(first:$size){edges{node{wallpaperId}}}}',
      { variables: { size } }
    );
    expect(response.json().errors?.[0]).toMatchObject({
      message: 'Page size must be an integer between 1 and 100',
      extensions: { code: 'BAD_USER_INPUT' },
    });
    expect(catalogue.calls).toEqual([]);
  });

  it.each([undefined, 'Missing'])(
    'rejects ambiguous or unknown operation names without execution: %s',
    async (operationName) => {
      const catalogue = http.observedCatalogue();
      const gateway = await http.security({}, { catalogue });
      const response = await gateway.query(
        'query First{searchWallpapers{edges{node{wallpaperId}}}} query Second{profile(id:"profile_a"){id}}',
        { operationName }
      );
      expect(response.json().errors).toHaveLength(1);
      expect(response.body).not.toContain('INTERNAL_SERVER_ERROR');
      expect(catalogue.calls).toEqual([]);
    }
  );
});
