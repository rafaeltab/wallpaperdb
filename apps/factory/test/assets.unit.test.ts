import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { serveAssets } from '../src/http/index.js';

it('reports a missing frontend shell without disclosing its filesystem path', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'factory-missing-frontend-'));
  const app = Fastify();
  try {
    serveAssets(app, pathToFileURL(directory + sep));
    const response = await app.inject('/');
    expect(response.statusCode).toBe(500);
    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(response.body).not.toContain(directory);
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
