import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe } from 'vitest';
import { boardContract, drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures';
import { sqliteBoard } from '../src/adapters/store/index.js';

describe('SQLite board store contract', drivenAdapterIntegrationTests, () => {
  boardContract('sqlite board store', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-board-contract-'));
    return {
      store: sqliteBoard(directory, 'contract-scope'),
      reopen: () => sqliteBoard(directory, 'contract-scope'),
      close: () => rm(directory, { recursive: true, force: true }),
    };
  });
});
