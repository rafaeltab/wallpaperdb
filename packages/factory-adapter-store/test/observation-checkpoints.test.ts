import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { sqliteObservationCheckpoints } from '../src/index.js';
import { initializeState } from '@wallpaperdb/factory-platform';
import {
  drivenAdapterIntegrationTests,
  observationCheckpointsContract,
} from '@wallpaperdb/factory-test-fixtures';

it(
  'rolls back the cursor and all entity changes when publication is interrupted',
  drivenAdapterIntegrationTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-checkpoint-interruption-'));
    try {
      initializeState(directory);
      const store = sqliteObservationCheckpoints(directory);
      await Effect.runPromise(
        store.publish('owner', 0, {
          sequence: 10,
          value: 'before',
          entities: [{ id: 'activity', value: 'pending' }],
        })
      );
      const database = new Database(join(directory, 'factory.sqlite'));
      try {
        database.exec(
          "CREATE TRIGGER interrupt_observation BEFORE INSERT ON observation_entities WHEN NEW.id = 'interrupt' BEGIN SELECT RAISE(ABORT, 'controlled interrupted publication'); END"
        );
        await expect(
          Effect.runPromise(
            store.publish('owner', 1, {
              sequence: 20,
              value: 'after',
              replaceEntities: true,
              entities: [
                { id: 'activity', value: 'complete' },
                { id: 'interrupt', value: 'fail' },
              ],
            })
          )
        ).rejects.toBeDefined();
        expect(
          await Effect.runPromise(sqliteObservationCheckpoints(directory).read('owner'))
        ).toEqual({
          revision: 1,
          sequence: 10,
          value: 'before',
          entities: [{ id: 'activity', value: 'pending' }],
        });
      } finally {
        database.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

describe('SQLite observation checkpoints contract', drivenAdapterIntegrationTests, () => {
  observationCheckpointsContract('sqlite observation checkpoints', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-checkpoints-contract-'));
    initializeState(directory);
    return {
      store: sqliteObservationCheckpoints(directory),
      reopen: () => sqliteObservationCheckpoints(directory),
      close: () => rm(directory, { recursive: true, force: true }),
    };
  });
});
