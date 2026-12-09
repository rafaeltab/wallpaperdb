import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { fileMcpAuthorization, t3PermissionObservations } from '../src/index.js';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures';

it(
  'uses the configured T3 MCP credential and distinguishes auth rejection from an outage',
  drivenAdapterIntegrationTests,
  async () => {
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
      expect(
        await Effect.runPromise(t3PermissionObservations({ ...configuration, binary }))
      ).toEqual({
        't3-orchestration': 'missing',
      });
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
      const readable = await host.nodeCommand(
        't3-readable',
        `
      console.log(JSON.stringify({ structuredContent: { runtimeMode: 'approval-required', providers: [] } }));
    `
      );
      expect(
        await Effect.runPromise(t3PermissionObservations({ ...configuration, binary: readable }))
      ).toEqual({
        't3-orchestration': 'unverified',
      });
      for (const runtimeMode of ['auto-accept-edits', 'auto', 'full-access']) {
        const operating = await host.nodeCommand(
          `t3-${runtimeMode}`,
          `
      console.log(JSON.stringify({ structuredContent: { runtimeMode: '${runtimeMode}', providers: [] } }));
    `
        );
        expect(
          await Effect.runPromise(t3PermissionObservations({ ...configuration, binary: operating }))
        ).toEqual({ 't3-orchestration': 'granted' });
      }
    } finally {
      await host.cleanup();
    }
  }
);

it(
  'reports a missing T3 MCP authorization file as missing permission',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    try {
      expect(
        await Effect.runPromise(
          t3PermissionObservations({
            ...host.mcp,
            project: host.repository,
            binary: host.binary,
            mcpAuthorization: fileMcpAuthorization(join(host.directory, 'missing-authorization')),
          })
        )
      ).toEqual({ 't3-orchestration': 'missing' });
    } finally {
      await host.cleanup();
    }
  }
);

it(
  'leaves startup permission unverified when T3 would reject access after the deadline',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    try {
      const binary = await host.nodeCommand(
        't3-late-rejection',
        `
      setTimeout(() => {
        process.stderr.write('T3 Code MCP endpoint responded with HTTP 403.\\n');
        process.exitCode = 1;
      }, 5000);
    `
      );
      expect(
        await Effect.runPromise(
          t3PermissionObservations({ ...host.mcp, project: host.repository, binary })
        )
      ).toEqual({ 't3-orchestration': 'unverified' });
    } finally {
      await host.cleanup();
    }
  }
);

it(
  'reports an invalid authorization file without waiting on a pipe writer',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const pipe = join(host.directory, 'authorization.pipe');
    execFileSync('mkfifo', [pipe]);
    // The writer lets a regression finish rather than leaving a blocked open in the test worker.
    // biome-ignore lint/plugin/noTestSetTimeout: safety deadline unblocking FIFO pipe open if a regression hangs
    const release = setTimeout(async () => {
      const file = await open(pipe, constants.O_WRONLY | constants.O_NONBLOCK).catch(
        () => undefined
      );
      if (!file) return;
      try {
        await file.writeFile('Bearer controlled-fixture');
      } finally {
        await file.close();
      }
    }, 250);
    try {
      expect(
        await Effect.runPromise(
          t3PermissionObservations({
            project: host.repository,
            binary: host.binary,
            mcpEndpoint: host.mcp.mcpEndpoint,
            mcpAuthorization: fileMcpAuthorization(pipe),
          })
        )
      ).toEqual({ 't3-orchestration': 'missing' });
    } finally {
      clearTimeout(release);
      await host.cleanup();
    }
  }
);
