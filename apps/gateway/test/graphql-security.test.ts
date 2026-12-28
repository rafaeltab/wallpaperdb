import { metrics } from '@opentelemetry/api';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { gatewayDsl } from './dsl/index.js';
import { EmptyCatalogue } from './dsl/protocols/http-fixture.js';
import { drivingAdapterUnitTests } from './tags.js';

const { http } = gatewayDsl;

const defaultQuery =
  '{searchWallpapers(first:10){edges{node{wallpaperId asset{url capabilities{kind format range gamut}}}}}}';

afterEach(http.closeAll);

describe('GraphQL security admission driving contract', drivingAdapterUnitTests, () => {
  it('documents quota and overload responses with explicit cost and retry units', async () => {
    const gateway = await http.security();
    const response = await gateway.get('/documentation/json');
    expect(response.statusCode).toBe(200);
    const document = response.json();
    for (const method of ['get', 'post']) {
      const responses = document.paths['/graphql'][method].responses;
      expect(responses['429']).toMatchObject({
        headers: {
          'Retry-After': {
            schema: { type: 'integer' },
            description: expect.stringContaining('seconds'),
          },
          'X-RateLimit-Cost-Limit': { description: expect.stringContaining('points') },
        },
        content: {
          'application/json': {
            schema: {
              properties: {
                errors: {
                  items: {
                    properties: {
                      extensions: {
                        properties: {
                          code: { enum: ['RATE_LIMIT_EXCEEDED'] },
                          retryAfter: { description: expect.stringContaining('milliseconds') },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      });
      expect(responses['503']).toMatchObject({
        headers: { 'Retry-After': { description: expect.stringContaining('seconds') } },
        content: {
          'application/json': {
            schema: {
              properties: {
                errors: {
                  items: {
                    properties: {
                      extensions: { properties: { code: { enum: ['GATEWAY_OVERLOADED'] } } },
                    },
                  },
                },
              },
            },
          },
        },
      });
      expect(responses['2XX'].headers['X-RateLimit-Cost-Remaining'].description).toContain(
        'points'
      );
      expect(responses['2XX'].headers['X-RateLimit-Cost-Reset'].description).toContain(
        'milliseconds'
      );
    }
  });

  it('charges the selected operation with resolved default variables on repeated requests', async () => {
    const charges: unknown[] = [];
    const gateway = await http.security(
      {},
      {
        admission: {
          admit(_visitor, inspection) {
            charges.push(inspection);
            return Effect.succeed({ _tag: 'Allowed', remaining: 1000, reset: 0 });
          },
        },
      }
    );
    const text =
      'query Small($size:Int=2){searchWallpapers(first:$size){edges{node{wallpaperId}}}} query Large{searchWallpapers(first:100){edges{node{wallpaperId}}}}';
    await gateway.query(text, { operationName: 'Small' });
    await gateway.query(text, { operationName: 'Small' });
    expect(charges).toEqual([
      { _tag: 'Valid', cost: 25 },
      { _tag: 'Valid', cost: 25 },
    ]);
  });

  it.each([
    '{broken',
    '{unknown}',
    '{searchWallpapers(first:101){edges{node{wallpaperId}}}}',
    '{searchWallpapers(first:100){edges{node{wallpaperId asset{url capabilities{kind format}}}}}}',
  ])('charges 100 for inspection rejection: %s', async (text) => {
    const gateway = await http.security({ quotaCapacity: 106 });
    const rejected = await gateway.query(text);
    expect(rejected.json().errors).toBeDefined();
    expect(rejected.headers['x-ratelimit-cost-remaining']).toBe('6');
    expect(
      (await gateway.query('{getWallpaper(wallpaperId:"wlpr_a"){wallpaperId}}')).statusCode
    ).toBe(200);
    const denied = await gateway.query('{__typename}');
    expect(denied.statusCode).toBe(429);
    expect(denied.json().errors[0].extensions.code).toBe('RATE_LIMIT_EXCEEDED');
    expect(Number(denied.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('does not charge malformed HTTP or batches and publishes cost-point headers', async () => {
    const gateway = await http.security({ quotaCapacity: 6 });
    await gateway.sendRawPost({ nope: true });
    await gateway.sendRawPost('{', { headers: { 'content-type': 'application/json' } });
    await gateway.sendRawPost([{ query: '{__typename}' }]);
    await gateway.get('/graphql?query=%7B__typename%7D&variables=invalid');

    const response = await gateway.query('{getWallpaper(wallpaperId:"wlpr_a"){wallpaperId}}');
    expect(response.statusCode).toBe(200);
    expect(response.headers['x-ratelimit-cost-limit']).toBe('6');
    expect(response.headers['x-ratelimit-cost-remaining']).toBe('0');
    expect(response.headers['x-ratelimit-limit']).toBeUndefined();
    expect(response.headers['x-ratelimit-remaining']).toBeUndefined();
  });

  it('admits zero-cost operations and charges cached rejected queries on every request', async () => {
    const gateway = await http.security({ quotaCapacity: 200 });
    expect(
      (await gateway.query('{__typename @skip(if:true)}')).headers['x-ratelimit-cost-remaining']
    ).toBe('200');
    expect((await gateway.query('{unknown}')).headers['x-ratelimit-cost-remaining']).toBe('100');
    expect((await gateway.query('{unknown}')).headers['x-ratelimit-cost-remaining']).toBe('0');
    expect((await gateway.query('{unknown}')).statusCode).toBe(429);
  });

  it('retains the cost of backend failures', async () => {
    const catalogue = new EmptyCatalogue();
    catalogue.wallpaper = () => Effect.die('backend failed');
    const gateway = await http.security({ quotaCapacity: 6 }, { catalogue });
    expect(
      (await gateway.query('{getWallpaper(wallpaperId:"wlpr_a"){wallpaperId}}')).json().errors
    ).toBeDefined();
    expect((await gateway.query('{__typename}')).statusCode).toBe(429);
  });

  it('accepts depth-limit queries and returns rate headers', async () => {
    const gateway = await http.security();
    const result = await gateway.query(defaultQuery);
    expect(result.statusCode).toBe(200);
    expect(result.json().errors).toBeUndefined();
    expect(result.headers['x-ratelimit-cost-remaining']).toBe('999649');
    expect(result.headers['x-ratelimit-cost-reset']).toBeDefined();
  });

  it.each([
    { elapsedMs: 0, remaining: '0' },
    { elapsedMs: 100, remaining: '1' },
  ])(
    'shares the client quota across changing spoofed forwarded-IP headers after $elapsedMs ms',
    async ({ elapsedMs, remaining }) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(0);
      try {
        const gateway = await http.security({ quotaCapacity: 702 });
        const responses = [];
        for (const forwardedIp of ['198.51.100.1', '198.51.100.2', '198.51.100.3']) {
          if (responses.length === 1) vi.setSystemTime(elapsedMs);
          responses.push(
            await gateway.query(defaultQuery, {
              remoteAddress: '127.0.0.1',
              headers: {
                'user-agent': 'quota-contract',
                'x-forwarded-for': forwardedIp,
                forwarded: `for=${forwardedIp}`,
              },
            })
          );
        }
        expect(responses.map((response) => response.statusCode)).toEqual([200, 200, 429]);
        expect(responses.slice(0, 2).map((response) => response.json().errors)).toEqual([
          undefined,
          undefined,
        ]);
        expect(
          responses.slice(0, 2).map((response) => response.headers['x-ratelimit-cost-remaining'])
        ).toEqual(['351', remaining]);
        expect(responses[2]?.json().errors[0].extensions.code).toBe('RATE_LIMIT_EXCEEDED');
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('accepts forwarded client identity only through configured proxy peers', async () => {
    const gateway = await http.security({
      quotaCapacity: 351,
      trustedProxies: ['10.0.0.1', '10.0.1.0/24'],
    });
    const send = (remoteAddress: string, forwarded: string) =>
      gateway.query(defaultQuery, {
        remoteAddress,
        headers: { 'x-forwarded-for': forwarded },
      });
    expect((await send('10.0.0.1', '198.51.100.1')).statusCode).toBe(200);
    expect((await send('10.0.1.2', '198.51.100.1, 10.0.0.1')).statusCode).toBe(429);
    expect((await send('10.0.0.1', '198.51.100.2')).statusCode).toBe(200);
    expect((await send('198.51.100.3', '198.51.100.4')).statusCode).toBe(200);
    expect((await send('198.51.100.3', '198.51.100.5')).statusCode).toBe(429);
    expect((await send('10.0.0.1', '198.51.100.6, 198.51.100.2')).statusCode).toBe(429);
  });

  it.each(['/graphql?operationName=test', '/%67raphql'])(
    'limits GraphQL URL %s across user agent rotation',
    async (url) => {
      const gateway = await http.security({ quotaCapacity: 351 });
      expect((await gateway.query(defaultQuery)).statusCode).toBe(200);
      const limited = await gateway.query(defaultQuery, { url });
      expect(limited.statusCode).toBe(429);
      expect(limited.headers['retry-after']).toBe('60');
      expect(limited.json().errors[0].extensions.code).toBe('RATE_LIMIT_EXCEEDED');
      expect(
        (
          await gateway.query(defaultQuery, {
            headers: {
              'user-agent': 'other',
              authorization: 'Bearer caller-token',
              'x-forwarded-for': '198.51.100.9',
              forwarded: 'for=198.51.100.10',
            },
          })
        ).statusCode
      ).toBe(429);
    }
  );

  it('applies admission to GraphQL GET requests', async () => {
    const gateway = await http.security({ quotaCapacity: 6 });
    const params = { query: '{getWallpaper(wallpaperId:"wlpr_a"){wallpaperId}}' };
    expect((await gateway.getGraphql(params)).statusCode).toBe(200);
    expect((await gateway.getGraphql(params)).statusCode).toBe(429);
  });

  it('preserves admission and complexity decisions when recording security metrics fails', async () => {
    metrics.setGlobalMeterProvider({
      getMeter() {
        throw new Error('metrics unavailable');
      },
    });
    try {
      const gateway = await http.security({ quotaCapacity: 106, graphqlMaxComplexity: 20 });
      expect(
        (await gateway.query('{getWallpaper(wallpaperId:"wlpr_a"){wallpaperId}}')).json().errors
      ).toBeUndefined();
      expect((await gateway.query(defaultQuery)).json().errors[0].extensions.code).toBe(
        'COMPLEXITY_LIMIT_EXCEEDED'
      );
      expect((await gateway.query(defaultQuery)).statusCode).toBe(429);
      const batch = await gateway.sendRawPost(Array(11).fill({ query: defaultQuery }));
      expect(batch.json().errors[0].extensions.code).toBe('BATCH_LIMIT_EXCEEDED');
    } finally {
      metrics.disable();
    }
  });

  it('translates saturated quota commands into safe overload without executing catalogue work', async () => {
    const catalogue = http.observedCatalogue();
    const gateway = await http.security(
      {},
      { catalogue, admission: { admit: () => Effect.succeed({ _tag: 'Saturated' }) } }
    );
    const response = await gateway.query(defaultQuery);
    expect(response.statusCode).toBe(503);
    expect(response.headers['retry-after']).toBe('1');
    expect(response.json()).toMatchObject({
      errors: [
        {
          message: 'The gateway is busy. Please try again.',
          extensions: { code: 'GATEWAY_OVERLOADED' },
        },
      ],
    });
    expect(catalogue.calls).toEqual([]);
  });
});
