import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { availabilityContract } from './dsl/contracts/availability-contract.js';
import { gatewayDsl } from './dsl/index.js';
import { drivingAdapterUnitTests } from './tags.js';

describe('Availability domain contract (HTTP driver)', drivingAdapterUnitTests, () => {
  availabilityContract((options) => gatewayDsl.availability.overHttpDriver(options));
});

const serviceUnavailableType =
  'https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/service-unavailable.md';
const notFoundType =
  'https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/not-found.md';

describe('health HTTP contract', drivingAdapterUnitTests, () => {
  it.each(['degraded', 'unhealthy'] as const)(
    'represents %s health as Problem Details',
    async (status) => {
      const checks = { opensearch: status === 'degraded', nats: false, otel: false };
      const gateway = await gatewayDsl.availability.overHttp({
        availability: {
          health: () =>
            Effect.succeed({
              status,
              checks,
              timestamp: '2026-09-15T12:00:00.000Z',
              totalDurationMs: 25,
            }),
          ready: () => Effect.succeed({ ready: true, timestamp: '2026-09-15T12:00:00.000Z' }),
        },
      });
      try {
        const response = await gateway.health();
        gateway.expectProblemDetails(response, 503, {
          type: serviceUnavailableType,
          title: 'Service unavailable',
          healthStatus: status,
          timestamp: '2026-09-15T12:00:00.000Z',
          totalDurationMs: 25,
          checks,
        });
      } finally {
        await gateway.close();
      }
    }
  );

  it('documents health and readiness success schemas and Problem Details failures', async () => {
    const gateway = await gatewayDsl.availability.overHttp();
    try {
      const response = await gateway.openApiDocument();
      expect(response.status).toBe(200);
      const health = response.body.paths['/health'].get;
      const readiness = response.body.paths['/ready'].get;
      expect(health).toMatchObject({
        tags: ['Health'],
        responses: {
          200: {
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/HealthResponse' } },
            },
          },
          503: {
            content: {
              'application/problem+json': {
                schema: {
                  required: expect.arrayContaining([
                    'type',
                    'title',
                    'status',
                    'timestamp',
                    'healthStatus',
                    'checks',
                  ]),
                  properties: {
                    type: { enum: [serviceUnavailableType] },
                    status: { enum: [503] },
                    healthStatus: { enum: ['degraded', 'unhealthy', 'shutting_down'] },
                    totalDurationMs: { type: 'number' },
                    checks: { additionalProperties: { type: 'boolean' } },
                  },
                },
              },
            },
          },
        },
      });
      expect(readiness).toMatchObject({
        tags: ['Health'],
        responses: {
          200: {
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/ReadyResponse' } },
            },
          },
          503: {
            content: {
              'application/problem+json': {
                schema: {
                  required: expect.arrayContaining([
                    'type',
                    'title',
                    'status',
                    'timestamp',
                    'ready',
                  ]),
                  properties: {
                    type: { enum: [serviceUnavailableType] },
                    status: { enum: [503] },
                    ready: { enum: [false] },
                    reason: { type: 'string' },
                  },
                },
              },
            },
          },
        },
      });
    } finally {
      await gateway.close();
    }
  });

  it('returns healthy/ready success and Problem Details for unavailability and unknown routes', async () => {
    const gateway = await gatewayDsl.availability.overHttp();
    try {
      expect((await gateway.health()).body).toMatchObject({
        status: 'healthy',
        checks: { nats: true, opensearch: true, otel: true },
      });

      gateway.expectProblemDetails(await gateway.ready(), 503, {
        type: serviceUnavailableType,
        ready: false,
        reason: 'Service is not yet initialized',
      });

      gateway.markInitialized();
      expect((await gateway.ready()).body.ready).toBe(true);

      gateway.beginShutdown();
      const health = await gateway.health();
      gateway.expectProblemDetails(health, 503, {
        type: serviceUnavailableType,
        healthStatus: 'shutting_down',
        checks: {},
      });
      expect(health.body).not.toHaveProperty('totalDurationMs');

      gateway.expectProblemDetails(await gateway.ready(), 503, {
        type: serviceUnavailableType,
        ready: false,
        reason: 'Service is shutting down',
        timestamp: expect.any(String),
      });

      expect((await gateway.getPath('/unknown')).body).toMatchObject({
        status: 404,
        type: notFoundType,
      });
    } finally {
      await gateway.close();
    }
  });
});
