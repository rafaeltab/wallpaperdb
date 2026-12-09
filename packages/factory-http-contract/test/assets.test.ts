import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { serveAssets } from '../src/index.js';
import { drivingAdapterIntegrationTests } from './helpers/tags.js';

it(
  'serves the frontend shell and immutable JS and CSS assets while rejecting invalid paths',
  drivingAdapterIntegrationTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-http-assets-'));
    await mkdir(join(directory, 'assets'), { recursive: true });
    await writeFile(join(directory, 'index.html'), '<!doctype html><div id="root"></div>');
    await writeFile(join(directory, 'assets', 'app-123.js'), 'console.log("ok");');
    await writeFile(join(directory, 'assets', 'app-123.css'), 'body { color: black; }');
    const app = Fastify();
    serveAssets(app, pathToFileURL(directory + sep));
    try {
      const shell = await app.inject('/');
      expect(shell.statusCode).toBe(200);
      expect(shell.headers['content-type']).toContain('text/html');
      expect(shell.headers['cache-control']).toBe('no-cache');
      expect(shell.body).toContain('<div id="root"></div>');

      const js = await app.inject('/assets/app-123.js');
      expect(js.statusCode).toBe(200);
      expect(js.headers['content-type']).toContain('text/javascript');
      expect(js.headers['cache-control']).toBe('public, max-age=31536000, immutable');
      expect(js.body).toBe('console.log("ok");');

      const css = await app.inject('/assets/app-123.css');
      expect(css.statusCode).toBe(200);
      expect(css.headers['content-type']).toContain('text/css');
      expect(css.headers['cache-control']).toBe('public, max-age=31536000, immutable');
      expect(css.body).toBe('body { color: black; }');

      expect((await app.inject('/assets/missing.js')).statusCode).toBe(404);
      expect((await app.inject('/assets/..%2Findex.html')).statusCode).toBe(404);
      expect((await app.inject('/assets/app.txt')).statusCode).toBe(404);
    } finally {
      await app.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it(
  'reports a missing frontend shell as Problem Details without disclosing its filesystem path',
  drivingAdapterIntegrationTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-http-missing-'));
    const app = Fastify();
    serveAssets(app, pathToFileURL(directory + sep));
    try {
      const response = await app.inject('/');
      expect(response.statusCode).toBe(500);
      expect(response.headers['content-type']).toContain('application/problem+json');
      expect(response.json()).toEqual({
        type: 'https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/generic-server.md',
        status: 500,
        title: 'Factory frontend unavailable',
      });
      expect(response.body).not.toContain(directory);
    } finally {
      await app.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);
