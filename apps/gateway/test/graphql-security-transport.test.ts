import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { gatewayDsl } from './dsl/index.js';
import { EmptyCatalogue } from './dsl/protocols/http-fixture.js';
import { drivingAdapterUnitTests } from './tags.js';

const { http } = gatewayDsl;

const defaultQuery =
  '{searchWallpapers(first:10){edges{node{wallpaperId asset{url capabilities{kind format range gamut}}}}}}';

afterEach(http.closeAll);

describe('GraphQL HTTP transport security hardening', drivingAdapterUnitTests, () => {
  it.each([1, 11])('rejects batch arrays of size %i in GraphQL format', async (size) => {
    const gateway = await http.security();
    const response = await gateway.sendRawPost(
      Array.from({ length: size }, () => ({ query: defaultQuery }))
    );
    expect(response.statusCode).toBe(400);
    expect(response.json().errors[0].extensions.code).toBe(
      size > 10 ? 'BATCH_LIMIT_EXCEEDED' : 'BATCH_NOT_SUPPORTED'
    );
  });

  it.each([{ nodeEnv: 'production' as const }, { graphqlIntrospectionEnabled: false }])(
    'blocks introspection when configured %j',
    async (overrides) => {
      const gateway = await http.security(overrides);
      expect((await gateway.query('{__schema{queryType{name}}}')).json().errors).toBeDefined();
    }
  );

  it('permits test introspection and developer GraphiQL', async () => {
    const gateway = await http.security({ nodeEnv: 'development' });
    expect(
      (await gateway.query('{__schema{queryType{name}}}')).json().data.__schema.queryType.name
    ).toBe('Query');
    expect((await gateway.get('/graphiql')).statusCode).toBe(200);
  });

  it('preserves syntax and validation error responses and masks defects', async () => {
    const gateway = await http.security();
    expect((await gateway.query('{broken')).json().errors).toBeDefined();
    expect((await gateway.query('{unknown}')).json().errors).toBeDefined();
    const defective = new EmptyCatalogue();
    defective.search = () => Effect.die(new Error('secret database password'));
    const broken = await http.security({}, { catalogue: defective });
    const response = await broken.query(defaultQuery);
    expect(response.body).not.toContain('secret');
    expect(response.json().errors[0].extensions.code).toBe('INTERNAL_SERVER_ERROR');
    expect(response.json()).toHaveProperty('data');
  });

  it('formats malformed GraphQL JSON without leaking parser details', async () => {
    const gateway = await http.security();
    const response = await gateway.sendRawPost('{', {
      headers: { 'content-type': 'application/json' },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().errors).toBeDefined();
  });

  it('permits local development CORS and rejects lookalike hosts and production origins', async () => {
    const dev = await http.security({ nodeEnv: 'development' });
    const allowed = await dev.get('/health', { origin: 'http://localhost:3000' });
    expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(allowed.headers['access-control-expose-headers']).toContain('Retry-After');
    expect(allowed.headers['access-control-expose-headers']).toContain(
      'X-RateLimit-Cost-Remaining'
    );
    const disallowed = await dev.get('/health', {
      origin: 'https://localhost:3000.attacker.example',
    });
    expect(disallowed.headers['access-control-allow-origin']).toBeUndefined();
    const prod = await http.security({ nodeEnv: 'production' });
    expect(
      (await prod.get('/health', { origin: 'http://localhost:3000' })).headers[
        'access-control-allow-origin'
      ]
    ).toBeUndefined();
  });

  it.each([
    { fault: new Error('private backend failure'), status: 500 },
    { fault: 'private string failure', status: 500 },
    { fault: Object.assign(new Error('private status'), { statusCode: 400 }), status: 400 },
    { fault: Object.assign(new Error('private status'), { statusCode: 499 }), status: 499 },
    { fault: Object.assign(new Error('private status'), { statusCode: 399 }), status: 500 },
    { fault: Object.assign(new Error('private status'), { statusCode: 600 }), status: 500 },
    { fault: Object.assign(new Error('private status'), { statusCode: '400' }), status: 500 },
  ])('maps HTTP exceptions safely to Problem Details ($status)', async ({ fault, status }) => {
    const gateway = await http.security();
    gateway.app.get('/fault', async () => {
      throw fault;
    });
    const response = await gateway.get('/fault');
    expect(response.statusCode).toBe(status);
    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(response.json()).toEqual({
      status,
      title: status === 500 ? 'Internal server error' : 'Invalid request',
      type: `https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/${status === 500 ? 'generic-server' : 'invalid-request'}.md`,
    });
    expect(response.body).not.toContain('private');
  });

  it.each([
    { fault: new Error('private admission failure'), status: 500 },
    {
      fault: Object.assign(new Error('private admission status'), { statusCode: 400 }),
      status: 400,
    },
    {
      fault: Object.assign(new Error('private admission status'), { statusCode: 499 }),
      status: 499,
    },
    {
      fault: Object.assign(new Error('private admission status'), { statusCode: 399 }),
      status: 500,
    },
    {
      fault: Object.assign(new Error('private admission status'), { statusCode: 600 }),
      status: 500,
    },
    {
      fault: Object.assign(new Error('private admission status'), { statusCode: '400' }),
      status: 500,
    },
  ])(
    'maps pre-execution GraphQL transport defects to a safe GraphQL response ($status)',
    async ({ fault, status }) => {
      const gateway = await http.security(
        {},
        {
          admission: {
            admit() {
              throw fault;
            },
          },
        }
      );
      const response = await gateway.query(defaultQuery);
      expect(response.statusCode).toBe(status);
      expect(response.json()).toEqual({
        data: null,
        errors: [
          {
            message: status === 500 ? 'Internal server error' : 'Invalid request',
            extensions: { code: status === 500 ? 'INTERNAL_SERVER_ERROR' : 'BAD_REQUEST' },
          },
        ],
      });
    }
  );
});
