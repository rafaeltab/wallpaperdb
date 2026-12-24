import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { functionalDetailTests } from './helpers/tags.js';
afterEach(() => vi.unstubAllEnvs());
function required() {
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('S3_ENDPOINT', 'http://127.0.0.1:9000');
  vi.stubEnv('S3_ACCESS_KEY_ID', 'test-access');
  vi.stubEnv('S3_SECRET_ACCESS_KEY', 'test-secret');
  vi.stubEnv('NATS_URL', 'nats://127.0.0.1:4222');
}
it('parses infrastructure configuration once with existing defaults', functionalDetailTests, () => {
  required();
  for (const name of [
    'PORT',
    'S3_BUCKET',
    'S3_REGION',
    'NATS_STREAM',
    'OTEL_SERVICE_NAME',
    'OTEL_EXPORTER_OTLP_ENDPOINT',
    'ASSET_STREAM',
    'ASSET_SERVICE_URL',
  ])
    vi.stubEnv(name, undefined);
  expect(loadConfig()).toMatchObject({
    port: 3007,
    nodeEnv: 'test',
    s3Bucket: 'wallpapers',
    s3Region: 'us-east-1',
    natsStream: 'WALLPAPER',
    assetStream: 'ASSET',
    analysis: undefined,
    otelServiceName: 'wallpaperdb-color-extractor',
  });
});
it('rejects invalid startup configuration', functionalDetailTests, () => {
  required();
  vi.stubEnv('NODE_ENV', 'invalid');
  expect(() => loadConfig()).toThrow();
});
it(
  'requires a credential and an operator destination to analyze Assets',
  functionalDetailTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'color-extractor-config-'));
    try {
      const file = join(directory, 'operator-inbox.json');
      await writeFile(file, JSON.stringify({ operatorNotification: { token: 'inbox-token' } }));
      required();
      vi.stubEnv('ASSET_SERVICE_URL', 'http://asset:3003');
      vi.stubEnv('ASSET_ANALYSIS_SERVICE_TOKEN', 'service-token');
      vi.stubEnv('DATABASE_URL', 'postgresql://postgres:5432/colors');
      vi.stubEnv('OPERATOR_NOTIFICATION_URL', 'http://inbox:3012/events');
      vi.stubEnv('OPERATOR_NOTIFICATION_FILE', file);
      expect(loadConfig().analysis).toEqual({
        assetServiceUrl: 'http://asset:3003',
        serviceToken: 'service-token',
        databaseUrl: 'postgresql://postgres:5432/colors',
        operatorNotification: { url: 'http://inbox:3012/events', token: 'inbox-token' },
      });
      for (const name of [
        'ASSET_ANALYSIS_SERVICE_TOKEN',
        'DATABASE_URL',
        'OPERATOR_NOTIFICATION_URL',
      ]) {
        const value = process.env[name];
        vi.stubEnv(name, undefined);
        expect(() => loadConfig()).toThrow();
        vi.stubEnv(name, value);
      }
      vi.stubEnv('OPERATOR_NOTIFICATION_FILE', join(directory, 'missing.json'));
      expect(() => loadConfig()).toThrow();
    } finally {
      await rm(directory, { recursive: true });
    }
  }
);
