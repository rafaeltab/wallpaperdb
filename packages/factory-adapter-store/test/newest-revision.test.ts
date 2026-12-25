import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Control, Intent } from '@wallpaperdb/factory-capabilities/job';
import { initialScheduleState, type ScheduleState } from '@wallpaperdb/factory-capabilities/plan';
import { records, scheduleSchema, stateConnection } from '@wallpaperdb/factory-platform';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures';
import { eq, sql } from 'drizzle-orm';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fileScheduleStore, fileStore, sqlitePlanningSafety } from '../src/index.js';

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'factory-newest-revision-'));
});
afterEach(() => rm(directory, { recursive: true, force: true }));

const control = (revision: number): Control => ({ revision, cancelled: false, claimed: [] });
const wait = (revision: number) => ({
  revision,
  progress: `progress-${revision}`,
  deadline: 100,
  nudged: false,
});
const schedule = (revision: number) => ({ ...initialScheduleState, revision });

/** Writes text the stores themselves would refuse to save. */
const writeText = (name: string, text: string, namespace = '') =>
  stateConnection(directory, (db) =>
    db.run(
      sql`insert into ${records} (namespace, name, value) values (${namespace}, ${name}, ${text})`
    )
  );
const write = (name: string, value: unknown, namespace?: string) =>
  writeText(name, JSON.stringify(value), namespace);

const readers: {
  reader: string;
  kind: string;
  valid: (revision: number) => unknown;
  empty: unknown;
  read: () => Effect.Effect<unknown, unknown>;
}[] = [
  {
    reader: 'job control',
    kind: 'control',
    valid: control,
    empty: { revision: -1, cancelled: false, claimed: [] },
    read: () => fileStore(directory).readControl(),
  },
  {
    reader: 'wait record',
    kind: 'wait',
    valid: wait,
    empty: null,
    read: () => fileStore(directory).readWait(),
  },
  {
    reader: 'schedule',
    kind: 'schedule',
    valid: schedule,
    empty: initialScheduleState,
    read: () => fileScheduleStore(directory).read(),
  },
  {
    reader: 'planning safety schedule',
    kind: 'schedule',
    valid: schedule,
    empty: initialScheduleState,
    read: () => Effect.map(sqlitePlanningSafety(directory).read(), (value) => value.schedule),
  },
];

describe.each(readers)(
  'newest revision of the $reader',
  drivenAdapterIntegrationTests,
  ({ kind, valid, empty, read }) => {
    it('returns the initial value from an empty store', async () => {
      expect(await Effect.runPromise(read())).toEqual(empty);
    });

    it('orders revisions as numbers', async () => {
      for (let revision = 0; revision <= 10; revision++)
        write(`${kind}-${revision}.json`, valid(revision));
      expect(await Effect.runPromise(read())).toEqual(valid(10));
    });

    it('ignores unreadable older revisions', async () => {
      writeText(`${kind}-0.json`, '{broken');
      write(`${kind}-1.json`, { revision: 1 });
      write(`${kind}-2.json`, valid(2));
      expect(await Effect.runPromise(read())).toEqual(valid(2));
    });

    it('returns the newest record when an older revision is missing', async () => {
      write(`${kind}-0.json`, valid(0));
      write(`${kind}-2.json`, valid(2));
      expect(await Effect.runPromise(read())).toEqual(valid(2));
    });

    it('ignores other names and namespaces that share the prefix', async () => {
      write(`${kind}-0.json`, valid(0));
      for (const name of [`${kind}-7-claimed.json`, `${kind}-8.json.json`, `${kind}-x9.json`])
        write(name, valid(9));
      write(`${kind}-9.json`, valid(9), 'issue-1');
      expect(await Effect.runPromise(read())).toEqual(valid(0));
    });

    it.each([
      { problem: 'is malformed', text: '{broken' },
      { problem: 'is null', text: 'null' },
      { problem: 'fails its schema', text: '{"revision":1}' },
      { problem: 'has a revision that differs from its name', text: undefined },
    ])('fails when the newest record $problem', async ({ text }) => {
      write(`${kind}-0.json`, valid(0));
      writeText(`${kind}-1.json`, text ?? JSON.stringify(valid(0)));
      expect(await Effect.runPromise(Effect.flip(read()))).toMatchObject({ _tag: 'Unavailable' });
    });
  }
);

const stores: {
  record: string;
  save: (revision: number) => Effect.Effect<boolean, unknown>;
  read: () => Effect.Effect<unknown, unknown>;
}[] = [
  {
    record: 'job control',
    save: (revision: number) => fileStore(directory).saveControl(control(revision)),
    read: () => fileStore(directory).readControl(),
  },
  {
    record: 'wait record',
    save: (revision: number) => fileStore(directory).saveWait(wait(revision)),
    read: () => fileStore(directory).readWait(),
  },
  {
    record: 'schedule',
    save: (revision: number) => fileScheduleStore(directory).save(schedule(revision)),
    read: () => fileScheduleStore(directory).read(),
  },
];

describe.each(stores)('saving the $record', drivenAdapterIntegrationTests, ({ save, read }) => {
  it('accepts only the next revision, with one winner, past revision 9', async () => {
    for (let revision = 0; revision <= 10; revision++) {
      expect(await Effect.runPromise(save(revision + 1))).toBe(false);
      const competing = await Promise.all([
        Effect.runPromise(save(revision)),
        Effect.runPromise(save(revision)),
      ]);
      expect(competing.sort()).toEqual([false, true]);
    }
    expect(await Effect.runPromise(read())).toMatchObject({ revision: 10 });
  });
});

it(
  'reports the newest schedule revision without reading its content',
  drivenAdapterIntegrationTests,
  () => {
    writeText('schedule-10.json', '{broken');
    write('schedule-9.json', schedule(9));
    write('schedule-11-claimed.json', schedule(11));
    expect(Effect.runSync(fileScheduleStore(directory).revision)).toBe(10);
  }
);

describe('repeated schedule reads', drivenAdapterIntegrationTests, () => {
  const read = (store: ReturnType<typeof fileScheduleStore>) => Effect.runPromise(store.read());
  const save = (store: ReturnType<typeof fileScheduleStore>, state: ScheduleState) =>
    Effect.runPromise(store.save(state));

  it('validates each stored revision once', async () => {
    const store = fileScheduleStore(directory);
    await save(store, schedule(0));
    const parse = vi.spyOn(scheduleSchema, 'parse');
    try {
      for (let reads = 0; reads < 20; reads++) expect(await read(store)).toEqual(schedule(0));
      expect(parse).toHaveBeenCalledTimes(1);
      await save(fileScheduleStore(directory), schedule(1));
      parse.mockClear();
      for (let reads = 0; reads < 20; reads++) expect(await read(store)).toEqual(schedule(1));
      expect(parse).toHaveBeenCalledTimes(1);
    } finally {
      parse.mockRestore();
    }
  });

  it('sees every revision that another writer saves', async () => {
    const store = fileScheduleStore(directory);
    const other = fileScheduleStore(directory);
    const safety = sqlitePlanningSafety(directory);
    expect(await read(store)).toEqual(initialScheduleState);
    for (let revision = 0; revision < 6; revision += 2) {
      expect(await save(other, { ...schedule(revision), concurrency: revision + 1 })).toBe(true);
      expect(await read(store)).toMatchObject({ revision, concurrency: revision + 1 });
      const { state } = await Effect.runPromise(safety.read());
      expect(
        await Effect.runPromise(
          safety.commit({
            expectedVersion: state.version,
            expectedScheduleRevision: revision,
            state: { ...state, version: state.version + 1 },
            schedule: { ...schedule(revision + 1), paused: true },
          })
        )
      ).toBe('saved');
      expect(await read(store)).toMatchObject({ revision: revision + 1, paused: true });
    }
  });

  it('sees restored state that has an older or rewritten newest revision', async () => {
    const store = fileScheduleStore(directory);
    await save(store, schedule(0));
    await save(store, schedule(1));
    expect(await read(store)).toEqual(schedule(1));
    const rewritten = { ...schedule(1), concurrency: 9 };
    stateConnection(directory, (db) =>
      db.update(records).set({ value: rewritten }).where(eq(records.name, 'schedule-1.json')).run()
    );
    expect(await read(store)).toEqual(rewritten);
    stateConnection(directory, (db) =>
      db.delete(records).where(eq(records.name, 'schedule-1.json')).run()
    );
    expect(await read(store)).toEqual(schedule(0));
  });

  it('fails while the newest record is unreadable, then reads the next good one', async () => {
    const store = fileScheduleStore(directory);
    await save(store, schedule(0));
    await read(store);
    writeText('schedule-1.json', '{broken');
    for (let reads = 0; reads < 2; reads++)
      expect(await Effect.runPromise(Effect.flip(store.read()))).toMatchObject({
        _tag: 'Unavailable',
      });
    write('schedule-2.json', schedule(2));
    expect(await read(store)).toEqual(schedule(2));
  });

  it('refuses changes to the state its callers share', async () => {
    const store = fileScheduleStore(directory);
    const admission = { issue: 1, base: 'a'.repeat(40), context: '' };
    const saved = { ...schedule(0), admissions: [admission] };
    await save(store, saved);
    const state = await read(store);
    expect(() => Object.assign(state, { paused: true })).toThrow(TypeError);
    expect(() => Object.assign(state.admissions, { 0: undefined })).toThrow(TypeError);
    expect(() => Object.assign(state.admissions[0], { issue: 2 })).toThrow(TypeError);
    expect(await read(store)).toEqual(saved);
  });
});

it(
  'hands back a job using only its newest control revision',
  drivenAdapterIntegrationTests,
  async () => {
    const admission = { issue: 758, generation: 1, base: 'a'.repeat(40), context: 'Agreed scope' };
    const intent: Intent = {
      ...admission,
      id: 'job',
      issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/758',
      branch: 'factory/job',
      createdAt: 1,
      expectedStage: 'implementation',
    };
    const job = fileStore(join(directory, 'issue-758-generation-1'));
    const store = fileScheduleStore(directory);
    const initial = { ...schedule(0), admissions: [admission] };
    expect(await Effect.runPromise(store.save(initial))).toBe(true);
    expect(await Effect.runPromise(job.reserve(intent))).toBe(true);
    writeText('control-9.json', '{broken', 'issue-758-generation-1');
    write('control-10.json', control(10), 'issue-758-generation-1');

    expect(
      await Effect.runPromise(
        store.save(
          { ...initial, revision: 1, admissions: [], released: [{ admission, jobId: 'job' }] },
          [{ issue: 758, generation: 1, jobId: 'job', controlRevision: 10 }]
        )
      )
    ).toBe(true);
    expect(await Effect.runPromise(job.readControl())).toEqual({
      ...control(10),
      revision: 11,
      released: true,
    });
  }
);
