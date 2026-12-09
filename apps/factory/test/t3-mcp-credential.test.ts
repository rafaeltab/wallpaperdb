import { expect, it } from 'vitest';
import type { McpAuthorization } from '@wallpaperdb/factory-adapter-t3';
import { drivingAdapterUnitTests } from '@wallpaperdb/factory-test-fixtures/tags';
import { factoryServer, type RuntimeHealth } from '../src/http/index.js';

it('reports persistent MCP authentication failure in health', drivingAdapterUnitTests, async () => {
  let state: ReturnType<McpAuthorization['health']> = { state: 'ok' };
  const app = factoryServer({ close: async () => undefined } as never, undefined, {
    t3Mcp: () => state,
  });
  try {
    expect((await app.inject('/health')).json()).toEqual({ status: 'ok' });
    state = { state: 'failing', since: Date.parse('2026-12-07T00:00:00.000Z') };
    const response = await app.inject('/health');
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      status: 'degraded',
      t3Mcp: { state: 'authentication-failing', since: '2026-12-07T00:00:00.000Z' },
    });
  } finally {
    await app.close();
  }
});

it(
  'reports MCP authentication and the T3 runtime together in health',
  drivingAdapterUnitTests,
  async () => {
    let mcp: ReturnType<McpAuthorization['health']> = { state: 'ok' };
    let runtime: RuntimeHealth = {
      state: 'available',
      binary: '/t3/runtime/versions/1.2.3/t3',
    };
    const app = factoryServer({ close: async () => undefined } as never, undefined, {
      t3Mcp: () => mcp,
      t3Runtime: async () => runtime,
    });
    try {
      expect((await app.inject('/health')).json()).toEqual({ status: 'ok', t3Runtime: runtime });

      mcp = { state: 'failing', since: Date.parse('2026-12-07T00:00:00.000Z') };
      runtime = {
        state: 'unavailable',
        reason: 'state-missing',
        path: '/t3/runtime/service-state.json',
      };
      const both = await app.inject('/health');
      expect(both.statusCode).toBe(503);
      expect(both.json()).toEqual({
        status: 'degraded',
        t3Mcp: { state: 'authentication-failing', since: '2026-12-07T00:00:00.000Z' },
        t3Runtime: runtime,
      });

      mcp = { state: 'ok' };
      expect((await app.inject('/health')).json()).toEqual({
        status: 'degraded',
        t3Runtime: runtime,
      });
    } finally {
      await app.close();
    }
  }
);
