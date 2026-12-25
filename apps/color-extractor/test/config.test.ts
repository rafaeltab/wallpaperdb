import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { functionalDetailTests } from './helpers/tags.js';
afterEach(() => vi.unstubAllEnvs());
async function withInboxFile<A>(run: (file: string, directory: string) => Promise<A>) {
  const directory = await mkdtemp(join(tmpdir(), 'color-extractor-config-'));
  try {
    const file = join(directory, 'operator-inbox.json');
    await writeFile(file, JSON.stringify({ operatorNotification: { token: 'inbox-token' } }));
    return await run(file, directory);
  } finally {
    await rm(directory, { recursive: true });
  }
}
function required(inboxFile: string) {
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('NATS_URL', 'nats://127.0.0.1:4222');
  vi.stubEnv('ASSET_SERVICE_URL', 'http://asset:3003');
  vi.stubEnv('ASSET_ANALYSIS_SERVICE_TOKEN', 'service-token');
  vi.stubEnv('DATABASE_URL', 'postgresql://postgres:5432/colors');
  vi.stubEnv('OPERATOR_NOTIFICATION_URL', 'http://inbox:3012/events');
  vi.stubEnv('OPERATOR_NOTIFICATION_FILE', inboxFile);
}
it(
  'accepts only a strong backfill token, and treats an empty one as absent',
  functionalDetailTests,
  async () => {
    await withInboxFile(async (file) => {
      required(file);
      vi.stubEnv('GATEWAY_BACKFILL_SERVICE_TOKEN', 't'.repeat(32));
      expect(loadConfig().gatewayBackfillServiceToken).toBe('t'.repeat(32));
      vi.stubEnv('GATEWAY_BACKFILL_SERVICE_TOKEN', '');
      expect(loadConfig().gatewayBackfillServiceToken).toBeUndefined();
      vi.stubEnv('GATEWAY_BACKFILL_SERVICE_TOKEN', 't'.repeat(31));
      expect(() => loadConfig()).toThrow();
    });
  }
);
it(
  'parses infrastructure configuration once with existing defaults',
  functionalDetailTests,
  async () => {
    await withInboxFile(async (file) => {
      required(file);
      for (const name of [
        'PORT',
        'NATS_STREAM',
        'OTEL_SERVICE_NAME',
        'OTEL_EXPORTER_OTLP_ENDPOINT',
        'ASSET_STREAM',
      ])
        vi.stubEnv(name, undefined);
      expect(loadConfig()).toMatchObject({
        port: 3007,
        nodeEnv: 'test',
        natsStream: 'WALLPAPER',
        assetStream: 'ASSET',
        otelServiceName: 'wallpaperdb-color-extractor',
        analysis: {
          assetServiceUrl: 'http://asset:3003',
          serviceToken: 'service-token',
          databaseUrl: 'postgresql://postgres:5432/colors',
          operatorNotification: { url: 'http://inbox:3012/events', token: 'inbox-token' },
        },
      });
    });
  }
);
it('rejects invalid startup configuration', functionalDetailTests, async () => {
  await withInboxFile(async (file) => {
    required(file);
    vi.stubEnv('NODE_ENV', 'invalid');
    expect(() => loadConfig()).toThrow();
  });
});
it(
  'requires Asset service, database, credential, and operator destination',
  functionalDetailTests,
  async () => {
    await withInboxFile(async (file, directory) => {
      required(file);
      for (const name of [
        'ASSET_SERVICE_URL',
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
    });
  }
);
