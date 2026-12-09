import { chromium, expect as browserExpect } from '@playwright/test';
import { createServer } from 'vite';
import { expect, it } from 'vitest';
import {
  fakeV2Server,
  serveAssets,
  type FactoryV2Snapshot,
} from '@wallpaperdb/factory-http-contract';
import { uiCompositionTests } from './helpers/tags.js';

it(
  'serves the Project canvas and protects its commands in Vite and in the packaged app',
  uiCompositionTests,
  async () => {
    const app = fakeV2Server();
    serveAssets(app, new URL('../../dist/frontend/', import.meta.url));
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('Missing backend address');
    const backend = `http://127.0.0.1:${address.port}/`;
    const previous = process.env.FACTORY_BACKEND_URL;
    process.env.FACTORY_BACKEND_URL = backend;
    const vite = await createServer({ configFile: 'vite.config.ts', server: { port: 0 } });
    const browser = await chromium.launch({ headless: true });
    try {
      await vite.listen();
      const origin = vite.resolvedUrls?.local[0];
      if (!origin) throw new Error('Missing dev URL');
      expect((await fetch(new URL('@vite/client', origin))).status).toBe(200);
      const page = await browser.newPage();
      for (const [url, limit] of [
        [origin, 3],
        [backend, 4],
      ] as const) {
        await page.goto(new URL('?view=operations', url).href);
        await browserExpect(page.getByRole('group', { name: 'Factory activity' })).toBeVisible();
        await page.getByRole('button', { name: 'Factory settings', exact: true }).click();
        const settings = page.getByRole('dialog', { name: 'Factory controls' });
        await settings.getByLabel('Concurrency', { exact: true }).fill(String(limit));
        await settings.getByRole('button', { name: 'Apply controls' }).click();
        await browserExpect(page.getByText('Command succeeded', { exact: true })).toBeVisible();

        const boardUrl = new URL('api/v2/board', url);
        const board: FactoryV2Snapshot = await (await fetch(boardUrl)).json();
        const configure = Object.values(board.entities.actions).find(
          (action) => action.kind === 'configure'
        );
        if (configure?.availability.state !== 'available') throw new Error('Configure unavailable');
        const response = await fetch(new URL('api/v2/commands', url), {
          method: 'POST',
          headers: { origin: 'https://foreign.test', 'content-type': 'application/json' },
          body: JSON.stringify({
            commandId: '65361fc1-cee7-46c7-aefb-6bfbf75d1824',
            kind: 'configure',
            actionId: configure.id,
            precondition: configure.availability.precondition,
            payload: {
              paused: true,
              concurrency: { kind: 'limited', maximum: 7 },
              admissionAllowance: board.meta.factory.admission.limit,
            },
          }),
        });
        expect(response.status).toBe(403);
        const current: FactoryV2Snapshot = await (await fetch(boardUrl)).json();
        expect(current.meta.factory.concurrency.limit).toEqual({ kind: 'limited', maximum: limit });
      }
    } finally {
      await browser.close();
      await vite.close();
      await app.close();
      if (previous === undefined) delete process.env.FACTORY_BACKEND_URL;
      else process.env.FACTORY_BACKEND_URL = previous;
    }
  }
);
