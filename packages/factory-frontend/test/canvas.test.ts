import { mkdir } from 'node:fs/promises';
import { chromium, expect as browserExpect, type Locator, type Response } from '@playwright/test';
import { createServer } from 'vite';
import { expect, it } from 'vitest';
import {
  fakeV2Server,
  type FactoryV2CommandReceipt,
  type FactoryV2Snapshot,
} from '@wallpaperdb/factory-http-contract';
import { uiCompositionTests } from './helpers/tags.js';
it('keeps dated attention and toolbar controls accessible at narrow widths', {
  ...uiCompositionTests,
  timeout: 60000,
}, async () => {
  const backend = fakeV2Server({ epoch: 'attention-browser' });
  const previous = process.env.FACTORY_BACKEND_URL;
  let vite: Awaited<ReturnType<typeof createServer>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const seed = (await backend.inject('/api/v2/board')).json<FactoryV2Snapshot>();
    const board: FactoryV2Snapshot = {
      ...seed,
      entities: {
        ...seed.entities,
        sources: Object.fromEntries(
          Object.entries(seed.entities.sources).map(([id, source]) => [
            id,
            {
              ...source,
              observedAt: source.kind === 'factory' ? null : '2020-01-02T12:00:00.000Z',
              staleAt: source.kind === 'factory' ? null : '2020-01-02T12:01:00.000Z',
              refresh: source.kind === 'factory' ? 'unavailable' : 'failed',
            },
          ])
        ),
      },
    };
    await backend.listen({ host: '127.0.0.1', port: 0 });
    const address = backend.server.address();
    if (!address || typeof address === 'string') throw new Error('Missing backend address');
    process.env.FACTORY_BACKEND_URL = `http://127.0.0.1:${address.port}`;
    vite = await createServer({ configFile: 'vite.config.ts', server: { port: 0 } });
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    let served = seed;
    await page.route('**/api/v2/board', (route) => route.fulfill({ json: served }));
    await vite.listen();
    const origin = vite.resolvedUrls?.local[0];
    if (!origin) throw new Error('Missing Vite origin');
    const warning = page.getByRole('status').filter({ hasText: 'Attention count may be outdated' });
    const attention = page.getByRole('button', {
      name: 'Highlight 2 items needing human attention',
      exact: true,
    });
    const date = attention.locator('time');
    for (const width of [1280, 900, 320]) {
      await page.setViewportSize({ width, height: 800 });
      served = seed;
      await page.goto(origin);
      await browserExpect(attention).toContainText('need attention');
      const baseline = await attention.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const toolbar = element.closest('header');
        if (!toolbar) throw new Error('Missing toolbar');
        const buttons = Array.from(toolbar.querySelectorAll('button')).map((button) =>
          button.getBoundingClientRect()
        );
        return {
          textTop: range.getBoundingClientRect().top,
          height: element.getBoundingClientRect().height,
          controlsHeight:
            Math.max(...buttons.map((r) => r.bottom)) - Math.min(...buttons.map((r) => r.top)),
        };
      });
      served = board;
      await page.reload();
      await browserExpect(warning).toContainText('Attention count may be outdated');
      await browserExpect(attention).toContainText('as of 2020-01-02 12:00Z');
      await browserExpect(date).toHaveAttribute('datetime', '2020-01-02T12:00:00.000Z');
      const bounds = await date.evaluate((element) => {
        const warning = element.getBoundingClientRect(),
          toolbar = element.closest('header')?.getBoundingClientRect();
        if (!toolbar) throw new Error('Missing toolbar');
        return {
          top: warning.top,
          bottom: warning.bottom,
          toolbarTop: toolbar.top,
          toolbarBottom: toolbar.bottom,
          height: toolbar.height,
        };
      });
      expect(bounds.height).toBe(width <= 700 ? 100 : 44);
      expect(bounds.top, `attention date at width ${width}`).toBeGreaterThanOrEqual(
        Math.min(bounds.toolbarTop, baseline.textTop)
      );
      expect(bounds.bottom).toBeLessThanOrEqual(bounds.toolbarBottom);
      const controls = await attention.evaluate((element) => {
        const toolbar = element.closest('header');
        if (!toolbar) throw new Error('Missing toolbar');
        const buttons = Array.from(toolbar.querySelectorAll('button')).map((button) =>
          button.getBoundingClientRect()
        );
        return {
          height: element.getBoundingClientRect().height,
          controlsHeight:
            Math.max(...buttons.map((r) => r.bottom)) - Math.min(...buttons.map((r) => r.top)),
        };
      });
      expect(controls.height).toBe(baseline.height);
      expect(controls.controlsHeight).toBeLessThanOrEqual(bounds.height);
      await attention.focus();
      const settings = page.getByRole('button', { name: 'Factory settings', exact: true });
      await settings.focus();
      await browserExpect(settings).toBeFocused();
      const button = await settings.boundingBox();
      if (!button) throw new Error('Missing settings bounds');
      expect(button.x).toBeGreaterThanOrEqual(0);
      expect(button.x + button.width).toBeLessThanOrEqual(width);
      expect(await page.evaluate(() => window.scrollX)).toBe(0);
    }
    expect(errors).toEqual([]);
  } finally {
    await browser?.close();
    await vite?.close();
    await backend.close();
    if (previous === undefined) delete process.env.FACTORY_BACKEND_URL;
    else process.env.FACTORY_BACKEND_URL = previous;
  }
});
it('uses the canvas and every command flow against the real fake v2 HTTP server', {
  ...uiCompositionTests,
  timeout: 60000,
}, async () => {
  const backend = fakeV2Server({ epoch: 'browser' });
  await backend.listen({ host: '127.0.0.1', port: 0 });
  const address = backend.server.address();
  if (!address || typeof address === 'string') throw new Error('Missing backend address');
  const previous = process.env.FACTORY_BACKEND_URL;
  process.env.FACTORY_BACKEND_URL = `http://127.0.0.1:${address.port}`;
  const vite = await createServer({ configFile: 'vite.config.ts', server: { port: 0 } });
  const browser = await chromium.launch({ headless: true });
  const directory = process.env.FACTORY_DEMO_DIRECTORY;
  if (directory) await mkdir(directory, { recursive: true });
  const context = await browser.newContext({
    viewport: { width: 1600, height: 1000 },
    recordVideo: directory ? { dir: directory, size: { width: 1600, height: 1000 } } : undefined,
  });
  const page = await context.newPage();
  const errors: string[] = [];
  const commandsPath = '/api/v2/commands';
  const observedReceipts = new Map<string, Response>();
  const observeReceipt = (response: Response) => {
    const path = new URL(response.url()).pathname;
    if (
      response.ok() &&
      response.request().method() === 'GET' &&
      path.startsWith(`${commandsPath}/`)
    )
      observedReceipts.set(path, response);
  };
  const submitCommand = async (button: Locator) => {
    const [response] = await Promise.all([
      page.waitForResponse(
        (candidate) =>
          candidate.request().method() === 'POST' &&
          new URL(candidate.url()).pathname === commandsPath,
        { timeout: 5000 }
      ),
      button.click(),
    ]);
    expect(response.status()).toBe(202);
    const receipt: FactoryV2CommandReceipt = await response.json();
    expect(receipt.state).toBe('accepted');
    const path = `${commandsPath}/${encodeURIComponent(receipt.commandId)}`;
    // Advance the poll while the browser and fake server exchange the real receipt.
    await browserExpect
      .poll(
        async () => {
          const current: FactoryV2CommandReceipt | undefined = await observedReceipts
            .get(path)
            ?.json();
          if (current?.state === 'succeeded' && current.commandId === receipt.commandId)
            return true;
          await page.clock.fastForward(1000);
          return false;
        },
        { intervals: [25, 50, 100] }
      )
      .toBe(true);
  };
  page.on('response', observeReceipt);
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await vite.listen();
    const origin = vite.resolvedUrls?.local[0];
    if (!origin) throw new Error('Missing Vite origin');
    await page.clock.install();
    await page.goto(origin);
    await browserExpect(page.getByRole('group', { name: 'Factory activity' })).toBeVisible();
    // These measurements distinguish the selected prototype from the rejected redesign.
    // Activity can render before the canvas layout has settled.
    await browserExpect
      .poll(() => page.locator('.cc-toolbar').evaluate((el) => el.getBoundingClientRect().height))
      .toBe(44);
    await browserExpect(page.locator('.cc-world')).toHaveCSS(
      'transform',
      'matrix(0.9, 0, 0, 0.9, 12, 12)'
    );
    await browserExpect(page.locator('.cc-issue-card').first()).toHaveCSS('width', '384px');
    await page.getByRole('button', { name: 'Fit all nodes', exact: true }).click();
    await browserExpect(
      page.getByRole('button', { name: 'Highlight 2 items needing human attention', exact: true })
    ).toBeVisible();
    expect(await page.getByRole('button', { name: 'Design variants' }).count()).toBe(0);
    await page
      .getByRole('button', { name: 'Highlight 2 items needing human attention', exact: true })
      .click();
    expect(await page.locator('.cc-item.cc-selected').count()).toBe(2);
    await page
      .getByRole('button', { name: 'Highlight 2 items needing human attention', exact: true })
      .click();
    await page.locator('.cc-parent-head[data-card]').first().click();
    await browserExpect(page.getByRole('toolbar', { name: 'Selected item actions' })).toBeVisible();
    expect(await page.locator('.cc-parent-focused').count()).toBe(1);
    await page.keyboard.press('Escape');
    const planned = page.locator('[data-area=planned]');
    const originalItemCount = await page.locator('.cc-item').count();
    await planned.getByRole('button', { name: 'Collapse all Planned', exact: true }).click();
    await browserExpect(page.locator('.cc-item')).toHaveCount(5);
    await planned.getByRole('button', { name: 'Expand all Planned', exact: true }).click();
    await browserExpect(page.locator('.cc-item')).toHaveCount(originalItemCount);
    await page.getByRole('button', { name: 'Factory settings', exact: true }).click();
    const settings = page.getByRole('dialog', { name: 'Factory controls' });
    await settings.getByLabel('Concurrency', { exact: true }).fill('5');
    await settings.getByLabel('Admission allowance', { exact: true }).fill('12');
    await settings.getByLabel('Model', { exact: true }).fill('gpt-6.2-sol');
    await settings.getByLabel('Reasoning effort', { exact: true }).selectOption('high');
    await settings.getByLabel('Execution mode', { exact: true }).selectOption('fast');
    await settings.getByLabel('Permission level', { exact: true }).selectOption('auto');
    await submitCommand(settings.getByRole('button', { name: 'Apply controls' }));
    await browserExpect(page.getByText('Command succeeded', { exact: true })).toBeVisible();
    await settings.getByRole('button', { name: 'Close Factory controls' }).click();
    await page.getByRole('button', { name: 'Factory settings', exact: true }).click();
    await browserExpect(settings.getByLabel('Concurrency', { exact: true })).toHaveValue('5');
    await browserExpect(settings.getByLabel('Model', { exact: true })).toHaveValue('gpt-6.2-sol');
    await browserExpect(settings.getByLabel('Reasoning effort', { exact: true })).toHaveValue(
      'high'
    );
    await browserExpect(settings.getByLabel('Execution mode', { exact: true })).toHaveValue('fast');
    await browserExpect(settings.getByLabel('Permission level', { exact: true })).toHaveValue(
      'auto'
    );
    if (directory) await page.screenshot({ path: `${directory}/factory-execution-settings.png` });
    await settings.getByRole('button', { name: 'Close Factory controls' }).click();
    await page.getByRole('button', { name: '◇ Preview plan', exact: true }).click();
    const plan = page.getByRole('dialog', { name: 'Plan preview' });
    await submitCommand(plan.getByRole('button', { name: 'Generate plan preview' }));
    await browserExpect(plan.getByRole('heading', { name: 'Deferred' })).toBeVisible();
    await browserExpect(page.getByText('Command succeeded', { exact: true })).toBeVisible();
    if (directory) await page.screenshot({ path: `${directory}/factory-plan.png` });
    await plan.getByRole('button', { name: 'Close Plan preview' }).click();
    await page.getByRole('button', { name: '+ Start issue', exact: true }).click();
    const start = page.getByRole('dialog', { name: 'Start an issue' });
    await start.getByLabel('Search issues').fill('1001');
    await start
      .getByRole('button', { name: '#1001 Add a searchable issue list', exact: true })
      .click();
    await start.getByLabel('Execution context').fill('Implement the selected issue');
    await submitCommand(start.getByRole('button', { name: 'Start selected issue', exact: true }));
    await browserExpect(page.getByText('Command succeeded', { exact: true })).toBeVisible();
    await start.getByRole('button', { name: 'Close Start an issue' }).click();
    await page.getByRole('button', { name: 'Factory settings', exact: true }).click();
    await browserExpect(settings.getByText(/5 distinct admissions consumed/)).toBeVisible();
    await settings.getByRole('button', { name: 'Close Factory controls' }).click();
    await page.getByRole('button', { name: 'Fit all nodes', exact: true }).click();
    await page.locator('.cc-item').filter({ hasText: 'Reconcile a paused worker' }).click();
    await page.getByRole('button', { name: 'Details', exact: true }).click();
    const details = page.getByRole('dialog', { name: 'Work item details' });
    await browserExpect(
      details.getByRole('heading', { name: 'Reconcile a paused worker' })
    ).toBeVisible();
    await browserExpect(details.getByText('Loading versioned details…')).toHaveCount(0);
    await submitCommand(details.getByRole('button', { name: 'Resume job', exact: true }));
    await browserExpect(page.getByText('Command succeeded', { exact: true })).toBeVisible();
    await details.getByRole('button', { name: 'Close Work item details' }).click();
    await page.getByRole('button', { name: 'Cancel job', exact: true }).click();
    await submitCommand(
      page
        .getByRole('dialog', { name: 'Cancel job' })
        .getByRole('button', { name: 'Confirm cancellation' })
    );
    await browserExpect(page.getByText('Command succeeded', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Factory settings', exact: true }).click();
    await browserExpect(settings.getByText(/5 distinct admissions consumed/)).toBeVisible();
    await settings.getByRole('button', { name: 'Close Factory controls' }).click();
    if (directory) await page.screenshot({ path: `${directory}/factory-canvas.png` });
    expect(errors).toEqual([]);
  } catch (error) {
    // biome-ignore lint/performance/useDomNodeTextContent: Playwright reports the visible page text in failure diagnostics.
    console.error({ errors, body: await page.locator('body').innerText() });
    if (directory) await page.screenshot({ path: `${directory}/failure.png` });
    throw error;
  } finally {
    page.off('response', observeReceipt);
    await context.close();
    await browser.close();
    await vite.close();
    await backend.close();
    if (previous === undefined) delete process.env.FACTORY_BACKEND_URL;
    else process.env.FACTORY_BACKEND_URL = previous;
  }
});

it.each([100, 200, 300] as const)(
  'renders the archived %i-item scale scenario through the public v2 data model',
  {
    ...uiCompositionTests,
    // Quarantined: https://github.com/rafaeltab/wallpaperdb/issues/1246
    tags: [...uiCompositionTests.tags, 'status/flaky', 'status/quarantined'],
    timeout: 120000,
  },
  async (count) => {
    const { buildScaleFixture } = await import('./fixtures/canvas/factory-scale-fixture.js');
    const { scenarioBoard } = await import('./fixtures/canvas/board.js');
    const backend = fakeV2Server({ epoch: 'scale-browser' });
    const seed = (await backend.inject('/api/v2/board')).json<
      import('@wallpaperdb/factory-http-contract').FactoryV2Snapshot
    >();
    const vite = await createServer({ configFile: 'vite.config.ts', server: { port: 0 } });
    const browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({
      viewport: { width: 1600, height: 1000 },
      reducedMotion: 'reduce',
    });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    // Rendering and routing every item is CPU-bound and slows down on a loaded CI runner.
    const scaleWait = { timeout: 30000 };
    try {
      await vite.listen();
      const origin = vite.resolvedUrls?.local[0];
      if (!origin) throw new Error('Missing Vite origin');
      const fixture = buildScaleFixture(count),
        board = scenarioBoard(seed, fixture);
      await page.unroute('**/api/v2/board');
      await page.route('**/api/v2/board', (route) => route.fulfill({ json: board }));
      await page.goto(origin);
      await browserExpect(page.locator('.cc-item')).toHaveCount(count, scaleWait);
      await browserExpect(page.locator('.cc-viewport')).toHaveAttribute(
        'aria-busy',
        'false',
        scaleWait
      );
      await browserExpect(page.locator('.cc-item').first()).toBeVisible();
      const styles = await page.locator('.cc-app').evaluate((app) => {
        const style = (selector: string) => {
          const element = app.querySelector(selector);
          if (!element) throw new Error(`Missing scale element: ${selector}`);
          return getComputedStyle(element);
        };
        return {
          issueWidth: style('.cc-issue-card').width,
          panelWidth: style('.cc-pr-panel').width,
          rowHeight: style('.cc-pr-row').height,
          titleSize: style('.cc-title').fontSize,
          highlight: app.classList.contains('cc-highlight-status-glow'),
          columns: new Set(
            Array.from(app.querySelectorAll('.cc-pr-panel')).map((panel) =>
              panel instanceof HTMLElement ? panel.style.left : ''
            )
          ).size,
        };
      });
      expect(styles).toEqual({
        issueWidth: '384px',
        panelWidth: '768px',
        rowHeight: '56px',
        titleSize: '13px',
        highlight: true,
        columns: 3,
      });
      await page.getByRole('button', { name: 'Fit all nodes' }).click();
      if (process.env.FACTORY_DEMO_DIRECTORY)
        await page.screenshot({ path: `${process.env.FACTORY_DEMO_DIRECTORY}/scale-${count}.png` });
      await page.getByRole('button', { name: 'Collapse all sections' }).click();
      await browserExpect(page.locator('.cc-item')).toHaveCount(0, scaleWait);
      await page.getByRole('button', { name: 'Expand all sections' }).click();
      await browserExpect(page.locator('.cc-item')).toHaveCount(count, scaleWait);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
      await browser.close();
      await vite.close();
      await backend.close();
    }
  }
);
