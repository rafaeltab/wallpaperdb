import { handbackContract } from '@wallpaperdb/factory-test-fixtures';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Effect } from 'effect';
import { fileScheduleStore, fileStore } from '../src/adapters/store/index.js';
import { scheduleContract } from '@wallpaperdb/factory-test-fixtures';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures';
it(
  'durably reserves and compares revisions across independent filesystem store instances',
  drivenAdapterIntegrationTests,
  async () => {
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
  }
);

it.each([false, true])(
  'atomically guards handback release against cancellation and superseding job revisions: %s',
  drivenAdapterIntegrationTests,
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

it(
  'rejects a batch with an ambiguous later owner without retiring any job',
  drivenAdapterIntegrationTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-handback-ambiguous-'));
    try {
      const schedule = fileScheduleStore(directory);
      const first = { issue: 758, generation: 1, base: 'a'.repeat(40), context: 'Agreed scope' };
      const second = { ...first, issue: 759 };
      const initial = {
        revision: 0,
        concurrency: 2,
        allowance: 2,
        paused: false,
        admissions: [first, second],
      };
      expect(await Effect.runPromise(schedule.save(initial))).toBe(true);

      const control = { revision: 0, cancelled: false, claimed: [] };
      const owners = [
        { namespace: 'first', admission: first, id: 'first' },
        { namespace: 'second', admission: second, id: 'second' },
        { namespace: 'duplicate', admission: second, id: 'second' },
      ];
      for (const { namespace, admission, id } of owners) {
        const store = fileStore(join(directory, namespace));
        expect(
          await Effect.runPromise(
            store.reserve({
              ...admission,
              id,
              branch: `factory/${id}`,
              createdAt: 1,
              expectedStage: 'implementation',
              issueUrl: `https://github.com/rafaeltab/wallpaperdb/issues/${admission.issue}`,
            })
          )
        ).toBe(true);
        expect(await Effect.runPromise(store.saveControl(control))).toBe(true);
      }

      const released = [
        { admission: first, jobId: 'first' },
        { admission: second, jobId: 'second' },
      ];
      const guards = released.map(({ admission: { issue, generation }, jobId }) => ({
        issue,
        generation,
        jobId,
        controlRevision: 0,
      }));
      expect(
        await Effect.runPromise(
          schedule.save({ ...initial, revision: 1, admissions: [], released }, guards)
        )
      ).toBe(false);
      expect(await Effect.runPromise(fileScheduleStore(directory).read())).toEqual(initial);
      for (const { namespace } of owners) {
        expect(
          await Effect.runPromise(fileStore(join(directory, namespace)).readControl())
        ).toEqual(control);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);
