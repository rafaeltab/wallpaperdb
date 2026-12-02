import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { t3PermissionObservations } from '../src/adapters/t3/index.js';
import { protocol } from './fixtures/setup.js';

it('uses the configured T3 MCP credential and distinguishes auth rejection from an outage', async () => {
  const host = await protocol();
  const configuration = { ...host.mcp, project: host.repository };
  try {
    const binary = await host.nodeCommand(
      't3-permission',
      `
      if (process.argv[2] !== 'acp-mcp-call' || process.argv[3] !== 'orchestrator_capabilities' ||
          process.env.T3_ACP_MCP_ENDPOINT !== 'http://controlled.invalid/mcp' ||
          process.env.T3_ACP_MCP_AUTHORIZATION !== 'Bearer controlled-fixture') process.exit(2);
      process.stderr.write('T3 Code MCP endpoint responded with HTTP 401.\\n');
      process.exit(1);
    `
    );
    expect(await Effect.runPromise(t3PermissionObservations({ ...configuration, binary }))).toEqual(
      {
        't3-orchestration': 'missing',
      }
    );
    const unavailable = await host.nodeCommand(
      't3-unavailable',
      `
      process.stderr.write('T3 Code MCP endpoint responded with HTTP 503.\\n');
      process.exit(1);
    `
    );
    expect(
      await Effect.runPromise(t3PermissionObservations({ ...configuration, binary: unavailable }))
    ).toEqual({
      't3-orchestration': 'unverified',
    });
  } finally {
    await host.cleanup();
  }
});
