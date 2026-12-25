import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { authorityFixture } from './fixtures/authority.js';
import { functionalDetailTests } from './helpers/tags.js';

const directory = mkdtempSync(join(tmpdir(), 'asset-config-'));
const authorityFile = join(directory, 'authority.json');
writeFileSync(authorityFile, JSON.stringify(authorityFixture()));
afterAll(() => rmSync(directory, { recursive: true }));
afterEach(() => vi.unstubAllEnvs());

it('requires a strong backfill token when one is set', functionalDetailTests, () => {
  for (const [name, value] of Object.entries({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://asset.example.test/asset',
    S3_ENDPOINT: 'http://storage.example.test',
    S3_ACCESS_KEY_ID: 'key',
    S3_SECRET_ACCESS_KEY: 'secret',
    NATS_URL: 'nats://nats.example.test',
    ASSET_AUTHORITY_FILE: authorityFile,
  }))
    vi.stubEnv(name, value);
  vi.stubEnv('GATEWAY_BACKFILL_SERVICE_TOKEN', 't'.repeat(32));
  expect(loadConfig().gatewayBackfillServiceToken).toBe('t'.repeat(32));
  vi.stubEnv('GATEWAY_BACKFILL_SERVICE_TOKEN', '');
  expect(loadConfig().gatewayBackfillServiceToken).toBeUndefined();
  vi.stubEnv('GATEWAY_BACKFILL_SERVICE_TOKEN', 't'.repeat(31));
  expect(() => loadConfig()).toThrow();
});
