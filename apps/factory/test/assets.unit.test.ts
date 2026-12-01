import { readFile } from 'node:fs/promises';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { serveAssets } from '../src/http/index.js';

vi.mock(import('node:fs/promises'), { spy: true });

it('serves the packaged canvas and its compiled same-origin assets', async () => {
  const app = Fastify();
  serveAssets(app);
  try {
    const shell = await app.inject('/');
    expect(shell.statusCode).toBe(200);
    const assets = [...shell.body.matchAll(/(?:src|href)="(\/assets\/[^" ]+)"/g)].map(
      (match) => match[1]
    );
    expect(assets.length).toBeGreaterThanOrEqual(2);
    const workers = new Set<string>();
    for (const path of assets) {
      const asset = await app.inject(path);
      expect(asset.statusCode).toBe(200);
      expect(asset.body.length).toBeGreaterThan(0);
      for (const match of asset.body.matchAll(/new Worker\(new URL\("([^" ]+)"/g))
        workers.add(new URL(match[1], `http://factory.test${path}`).pathname);
    }
    expect(workers.size, 'The Project canvas bundles its item dependency link worker').toBe(1);
    for (const path of workers) {
      const worker = await app.inject(path);
      expect(worker.statusCode, `Compiled worker ${path} must be served`).toBe(200);
      expect(worker.headers['content-type']).toContain('javascript');
    }
    expect((await app.inject('/assets/missing.js')).statusCode).toBe(404);
    expect((await app.inject('/assets/..%2Fpackage.json')).statusCode).toBe(404);
  } finally {
    await app.close();
  }
});

it('reports a missing frontend shell without disclosing its filesystem path', async () => {
  const app = Fastify();
  serveAssets(app);
  await app.ready();
  vi.mocked(readFile).mockRejectedValueOnce(new Error('/private/frontend'));
  try {
    const response = await app.inject('/');
    expect(response.statusCode).toBe(500);
    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(response.body).not.toContain('/private/frontend');
  } finally {
    vi.mocked(readFile).mockClear();
    await app.close();
  }
});
