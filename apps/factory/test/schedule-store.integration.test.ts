import { handbackContract } from './fixtures/handback-contract.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Effect } from 'effect';
import { fileScheduleStore, fileStore } from '../src/adapters/store/index.js';
import { scheduleContract } from './fixtures/schedule-contract.js';
it('durably reserves and compares revisions across independent filesystem store instances', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'factory-schedule-'));
  try {
    const store = fileScheduleStore(directory);
    expect(Effect.runSync(store.revision)).toBe(-1);
    await scheduleContract(store, () => fileScheduleStore(directory));
    expect(Effect.runSync(store.revision)).toBe(
      (await Effect.runPromise(fileScheduleStore(directory).read())).revision
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it.each([false, true])(
  'atomically guards handback release against cancellation and superseding job revisions: %s',
  async (cancelled) => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-handback-guard-'));
    try {
      await handbackContract(
        fileScheduleStore(directory),
        fileStore(directory),
        () => fileScheduleStore(directory),
        cancelled
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);
