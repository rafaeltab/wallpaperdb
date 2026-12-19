import { expect, it } from 'vitest';
import { runThroughEveryDriver } from '../src/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

it(
  'reads the rate limit of every resource through both drivers',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver((tester) => tester.github.readRateLimit());

    const unused = (limit: number, resetAt: string) => ({
      limit,
      used: 0,
      remaining: limit,
      resetAt,
    });
    const hourly = (limit: number) => unused(limit, '2026-01-01T01:00:00.000Z');
    const everyMinute = (limit: number) => unused(limit, '2026-01-01T00:01:00.000Z');
    expect(result).toEqual({
      ok: true,
      value: {
        resources: {
          core: hourly(5000),
          search: everyMinute(30),
          graphql: hourly(5000),
          integration_manifest: hourly(5000),
          source_import: everyMinute(100),
          code_scanning_autofix: everyMinute(10),
          actions_runner_registration: hourly(10000),
          scim: hourly(15000),
          dependency_snapshots: everyMinute(100),
          dependency_sbom: everyMinute(100),
          audit_log: hourly(1750),
          audit_log_streaming: hourly(15),
          code_search: everyMinute(10),
          copilot_usage_records: hourly(1750),
          enterprise_token_inventory: hourly(1750),
        },
        rate: hourly(5000),
      },
      quota: {
        resource: 'core',
        limit: 5000,
        remaining: 5000,
        used: 0,
        resetAt: '2026-01-01T01:00:00.000Z',
        retryAfterSeconds: null,
        graphqlCost: null,
      },
      scopes: ['repo', 'project'],
    });
  }
);

it('reports quota that decreases as requests are made', drivenAdapterIntegrationTests, async () => {
  const observed = await runThroughEveryDriver(async (tester) => {
    const reads = [
      await tester.github.readRepository(),
      await tester.github.readRepository(),
      await tester.github.readRepository(),
    ];
    const rateLimit = await tester.github.readRateLimit();
    return {
      afterEachRead: reads.map(({ quota }) => [quota.remaining, quota.used]),
      rateLimit: rateLimit.ok ? rateLimit.value.resources : null,
    };
  });

  expect(observed.afterEachRead).toEqual([
    [4999, 1],
    [4998, 2],
    [4997, 3],
  ]);
  expect(observed.rateLimit).toMatchObject({
    graphql: { limit: 5000, used: 3, remaining: 4997 },
    core: { limit: 5000, used: 0, remaining: 5000 },
  });
});

it(
  'restores a resource when the test moves time to its reset',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      await tester.github.readRepository();
      tester.advanceTime(3_599_000);
      const beforeReset = await tester.github.readRepository();
      tester.advanceTime(1_000);
      const afterReset = await tester.github.readRepository();
      return [beforeReset.quota, afterReset.quota];
    });

    expect(observed).toMatchObject([
      { remaining: 4998, used: 2, resetAt: '2026-01-01T01:00:00.000Z' },
      { remaining: 4999, used: 1, resetAt: '2026-01-01T02:00:00.000Z' },
    ]);
  }
);

it('reports the quota the test sets for a resource', drivenAdapterIntegrationTests, async () => {
  const observed = await runThroughEveryDriver(async (tester) => {
    tester.advanceTime(30_000);
    tester.setQuota('graphql', { limit: 10, remaining: 2, windowSeconds: 60 });
    tester.setQuota('not_reported_until_set', { limit: 10 });
    const read = await tester.github.readRepository();
    const rateLimit = await tester.github.readRateLimit();
    return { read: read.quota, rateLimit: rateLimit.ok ? rateLimit.value.resources : null };
  });

  expect(observed.read).toMatchObject({
    resource: 'graphql',
    limit: 10,
    remaining: 1,
    used: 9,
    resetAt: '2026-01-01T00:01:30.000Z',
  });
  expect(observed.rateLimit).toMatchObject({
    graphql: { limit: 10, used: 9, remaining: 1, resetAt: '2026-01-01T00:01:30.000Z' },
    not_reported_until_set: {
      limit: 10,
      used: 0,
      remaining: 10,
      resetAt: '2026-01-01T01:00:30.000Z',
    },
  });
});

it.each([[['public_repo', 'read:org']], [[]], [null]])(
  'reports the token scopes the test grants: %j',
  drivenAdapterIntegrationTests,
  async (scopes) => {
    const observed = await runThroughEveryDriver(async (tester) => {
      tester.setTokenScopes(scopes);
      const [repository, rateLimit] = [
        await tester.github.readRepository(),
        await tester.github.readRateLimit(),
      ];
      return [repository.scopes, rateLimit.scopes];
    });

    expect(observed).toEqual([scopes, scopes]);
  }
);

it(
  'refuses requests once a resource has no quota left, until the quota resets',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      tester.setQuota('graphql', { limit: 5000, remaining: 1 });
      const lastAllowed = await tester.github.readRepository();
      const refused = await tester.github.readRepository();
      const rateLimit = await tester.github.readRateLimit();
      tester.advanceTime(3_600_000);
      const afterReset = await tester.github.readRepository();
      return {
        lastAllowed: lastAllowed.ok,
        refused,
        rateLimit: rateLimit.ok ? rateLimit.value.resources.graphql : null,
        afterReset: [afterReset.ok, afterReset.quota.remaining],
      };
    });

    expect(observed).toEqual({
      lastAllowed: true,
      refused: {
        ok: false,
        failure: {
          kind: 'primary-quota-exhausted',
          status: 200,
          message: 'API rate limit exceeded for user ID 1.',
        },
        quota: {
          resource: 'graphql',
          limit: 5000,
          remaining: 0,
          used: 5000,
          resetAt: '2026-01-01T01:00:00.000Z',
          retryAfterSeconds: null,
          graphqlCost: null,
        },
        scopes: ['repo', 'project'],
      },
      rateLimit: { limit: 5000, used: 5000, remaining: 0, resetAt: '2026-01-01T01:00:00.000Z' },
      afterReset: [true, 4999],
    });
  }
);
