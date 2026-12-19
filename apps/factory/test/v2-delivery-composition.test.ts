import { readFile } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { startFactory } from '../src/composition/index.js';
import type { FactoryV2Snapshot } from '@wallpaperdb/factory-http-contract';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { serviceCompositionTests } from '@wallpaperdb/factory-test-fixtures';

it(
  'exposes acknowledged delivery through local HTTP while the provider observation remains blocked',
  serviceCompositionTests,
  async () => {
    const host = await protocol({ manualIssues: [577] });
    const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
    process.env.PATH = `${host.directory}:${previous.path}`;
    process.env.FACTORY_FIXTURE = host.configFile;
    let running: Awaited<ReturnType<typeof startFactory>> | undefined;
    let pending: Promise<unknown> | undefined;
    try {
      await host.save({ lost: false, delayObserve: true, base: host.base });
      const service = await startFactory({
        FACTORY_PROJECT: host.repository,
        ...host.mcpEnvironment,
        ...host.githubEnvironment,
        FACTORY_T3_PROJECT_ID: 'project-id',
        FACTORY_BASE: host.base,
        FACTORY_T3_BINARY: host.binary,
        FACTORY_STATE: `${host.directory}/state`,
        FACTORY_PORT: '0',
      });
      running = service;
      pending = service.start(577).catch(() => undefined);
      await vi.waitFor(
        async () => {
          expect(await readFile(`${host.directory}/observing-websocket`, 'utf8')).toBe('held');
        },
        { timeout: 3000, interval: 20 }
      );
      await vi.waitFor(
        async () => {
          const response = await service.app.inject('/api/v2/board');
          expect(response.statusCode).toBe(200);
          const board = response.json<FactoryV2Snapshot>();
          expect(board.entities.jobs['job:rafaeltab/wallpaperdb/577']).toMatchObject({
            lastAcceptedDelivery: { stage: 'implementation' },
            execution: { state: 'unknown' },
            stage: 'unknown',
          });
        },
        { timeout: 5000, interval: 20 }
      );
      expect((await service.app.inject('/health')).statusCode).toBe(200);
      expect(
        (await host.calls()).filter(
          (call) =>
            call.binary === 't3' && call.args[1] === 'start' && !call.args.includes('--help')
        )
      ).toHaveLength(1);
    } finally {
      await running?.close();
      await pending;
      process.env.PATH = previous.path;
      if (previous.fixture === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous.fixture;
      await host.cleanup();
    }
  }
);
