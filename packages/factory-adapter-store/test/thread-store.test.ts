import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe } from 'vitest';
import { initializeState } from '@wallpaperdb/factory-platform';
import { threadStoreContract } from '@wallpaperdb/factory-test-fixtures';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures/tags';
import { sqliteThreads } from '../src/index.js';

describe('SQLite T3 metadata store contract', drivenAdapterIntegrationTests, () => {
  threadStoreContract('SQLite T3 metadata store', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-thread-contract-'));
    initializeState(directory);
    return {
      store: sqliteThreads(directory),
      close: () => rm(directory, { recursive: true, force: true }),
    };
  });
});
