import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { startFactory } from '../src/composition/index.js';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { serviceCompositionTests } from '@wallpaperdb/factory-test-fixtures';

// Quarantined pending #1253 (intermittent missing observer file under load).
const quarantinedServiceCompositionTests = {
  ...serviceCompositionTests,
  tags: [...serviceCompositionTests.tags, 'status/flaky', 'status/quarantined'],
};
it(
  'bounds HTTP draining and cancels held observer subscriptions while preserving external work',
  quarantinedServiceCompositionTests,
  async () => {
    const host = await protocol({ origin: true, manualIssues: [576] });
    const oldPath = process.env.PATH;
    const oldFixture = process.env.FACTORY_FIXTURE;
    process.env.PATH = `${host.directory}:${oldPath}`;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      const running = await startFactory({
        FACTORY_PROJECT: host.repository,
        ...host.mcpEnvironment,
        ...host.githubEnvironment,
        FACTORY_T3_PROJECT_ID: 'project-id',
        FACTORY_BASE: host.base,
        FACTORY_T3_BINARY: host.binary,
        FACTORY_STATE: `${host.directory}/state`,
        FACTORY_PORT: '0',
      });
      try {
        const address = running.app.server.address();
        if (!address || typeof address === 'string') throw new Error('Missing address');
        const origin = `http://127.0.0.1:${address.port}`;
        expect(await running.start(576)).toMatchObject({ kind: 'job' });
        await host.save({ delayObserve: true });
        const request = fetch(`${origin}/api/v2/board`)
          .then((response) => response.text())
          .catch(() => null);
        await vi.waitFor(async () => {
          expect(await readFile(join(host.directory, 'observing-websocket'), 'utf8')).toBe('held');
        });
        const started = performance.now();
        await running.close();
        expect(performance.now() - started).toBeLessThan(8000);
        await request;
        await vi.waitFor(() => expect(host.observationConnections()).toBe(0), { timeout: 1000 });
        expect(
          JSON.parse(await readFile(join(host.directory, 'resource.json'), 'utf8'))
        ).toMatchObject({ threadId: 'thread-live', status: 'running' });
      } finally {
        await running.close();
      }
    } finally {
      process.env.PATH = oldPath;
      if (oldFixture === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = oldFixture;
      await host.cleanup();
    }
  }
);
