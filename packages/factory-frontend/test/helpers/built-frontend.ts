import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Page } from '@playwright/test';
import { onTestFailed } from 'vitest';

/** No server listens here. The .localhost name keeps the page a secure context. */
const origin = 'http://factory-frontend.localhost/';

/**
 * Serves the built frontend to the page through request interception and returns its URL.
 * Chromium aborts in-flight socket requests, loopback included, with ERR_NETWORK_CHANGED when
 * a container starts or stops on the host. One lost module leaves the page blank.
 * Register API routes after this call, because later routes take precedence.
 */
export async function serveBuiltFrontend(page: Page): Promise<string> {
  const directory = resolve('dist/frontend');
  const problems: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(`console: ${message.text()}`);
  });
  page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
  page.on('requestfailed', (request) =>
    problems.push(`request failed: ${request.url()} ${request.failure()?.errorText}`)
  );
  onTestFailed(() => console.error(`Browser problems:\n${problems.join('\n') || 'none'}`));
  await page.route('**/*', (route) => {
    const { pathname } = new URL(route.request().url());
    const path = join(directory, pathname === '/' ? 'index.html' : pathname);
    return existsSync(path) ? route.fulfill({ path }) : route.fulfill({ status: 404 });
  });
  return origin;
}
