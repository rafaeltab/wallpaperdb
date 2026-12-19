import { chromium, expect as browserExpect } from '@playwright/test';
import { expect, it, vi } from 'vitest';
import { startFactory } from '../src/composition/index.js';
import type { FactoryV2Snapshot } from '@wallpaperdb/factory-http-contract';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { journeyTests } from '@wallpaperdb/factory-test-fixtures';

// classification/uncertain: journey/e2e — drives the packaged UI in Chromium against a live factory with fake gh/t3 CLIs, not the whole system; is ui-composition/integration or service-composition/integration the better fit?
// Quarantined pending #1108 (intermittent 412 stale-action race on start command).
it('starts selected work from the packaged Project canvas through the live factory', {
  tags: [...journeyTests.tags, 'status/flaky', 'status/quarantined'],
}, async () => {
  const host = await protocol({ origin: true });
  const path = process.env.PATH;
  const fixture = process.env.FACTORY_FIXTURE;
  process.env.PATH = `${host.directory}:${path}`;
  process.env.FACTORY_FIXTURE = host.configFile;
  try {
    await host.save({
      lost: false,
      base: host.base,
      planning: {
        candidates: [],
        issues: [
          {
            number: 576,
            title: 'Selected canvas issue',
            body: 'Implement this issue only',
            state: 'OPEN',
            url: 'https://github.com/rafaeltab/wallpaperdb/issues/576',
            author: { login: 'rafaeltab' },
            labels: [{ id: 'L1', name: 'ready-for-agent', color: 'abcdef' }],
            assignees: [],
            comments: [],
            updatedAt: '2026-11-06T12:00:00Z',
          },
        ],
      },
      planner: { proposal: { selected: [], deferred: [] } },
    });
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
      if (!address || typeof address === 'string') throw new Error('Missing listener');
      const browser = await chromium.launch({ headless: true });
      const directory = process.env.FACTORY_DEMO_DIRECTORY;
      const context = await browser.newContext({
        recordVideo: directory ? { dir: directory } : undefined,
      });
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(5000);
        await page.goto(`http://127.0.0.1:${address.port}/`);
        await vi.waitFor(
          async () => {
            const board = (await running.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
            expect(
              board.entities.actions['action:start/issue:rafaeltab/wallpaperdb/576']
            ).toMatchObject({ availability: { state: 'available' } });
          },
          { timeout: 10000 }
        );
        await page.getByRole('button', { name: '+ Start issue', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: 'Start an issue' });
        await dialog.getByLabel('Search issues').fill('576');
        await dialog
          .getByRole('button', { name: '#576 Selected canvas issue', exact: true })
          .click();
        await dialog.getByLabel('Execution context').fill('Implement the selected issue only.');
        const [response] = await Promise.all([
          page.waitForResponse(
            (candidate) =>
              candidate.request().method() === 'POST' &&
              new URL(candidate.url()).pathname === '/api/v2/commands'
          ),
          dialog.getByRole('button', { name: 'Start selected issue', exact: true }).click(),
        ]);
        expect(response.status(), await response.text()).toBe(202);
        await browserExpect(page.getByText('Command succeeded', { exact: true })).toBeVisible({
          timeout: 15000,
        });
        const starts = (await host.calls()).filter(
          (call) =>
            call.binary === 't3' &&
            call.args[1] === 'start' &&
            call.args.some((arg: string) => arg.includes('[factory:'))
        );
        expect(starts).toHaveLength(1);
        expect(starts[0].args.join(' ')).toContain('Implement the selected issue only.');
      } finally {
        await context.close();
        await browser.close();
      }
    } finally {
      await running.close();
    }
  } finally {
    process.env.PATH = path;
    if (fixture === undefined) delete process.env.FACTORY_FIXTURE;
    else process.env.FACTORY_FIXTURE = fixture;
    await host.cleanup();
  }
});
