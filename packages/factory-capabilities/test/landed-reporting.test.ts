import { Deferred, Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { type Control, type JobStore, Unavailable } from '../src/capabilities/job/index.js';
import { completionFixture as fixture } from './fixtures/completion.js';
import { controlledStore } from './fixtures/store.js';
import { capabilityTests } from './helpers/tags.js';

describe('reporting a landed job', capabilityTests, () => {
  async function landedJob(store: JobStore = controlledStore()) {
    const begun: number[] = [];
    const reports: { generation: number; error?: string; controlRevision?: number }[] = [];
    let readsFail = false;
    let reportsFail = false;
    let acceptance: Effect.Effect<void> = Effect.void;
    const f = await fixture(
      3,
      {
        ...store,
        readControl: () =>
          readsFail
            ? Effect.fail(new Unavailable({ operation: 'read-control', cause: 'outage' }))
            : store.readControl(),
      },
      undefined,
      {
        begin: () =>
          Effect.sync(() => {
            begun.push(begun.length + 1);
            return begun.length;
          }),
        accepted: () => Effect.suspend(() => acceptance),
        failed: (generation, _intent, error) =>
          Effect.sync(() => {
            reports.push({ generation, error });
          }),
        observed: (generation, status) =>
          reportsFail
            ? Effect.fail(new Unavailable({ operation: 'report-observation', cause: 'outage' }))
            : Effect.sync(() => {
                if (status.kind === 'job')
                  reports.push({ generation, controlRevision: status.controlRevision });
              }),
      }
    );
    f.state({ observationStatus: 'completed', landed: true, inspectFailed: true });
    const change = (next: Partial<Control>) =>
      Effect.runPromise(
        Effect.flatMap(store.readControl(), (control) =>
          store.saveControl({ ...control, ...next, revision: control.revision + 1 })
        )
      );
    return {
      ...f,
      change,
      failReads: (value: boolean) => {
        readsFail = value;
      },
      failReports: (value: boolean) => {
        reportsFail = value;
      },
      holdAcceptance: () => {
        const reached = Deferred.makeUnsafe<void>();
        const released = Deferred.makeUnsafe<void>();
        acceptance = Deferred.succeed(reached, undefined).pipe(
          Effect.andThen(Deferred.await(released))
        );
        return {
          reached: () => Effect.runPromise(Deferred.await(reached)),
          release: () => Effect.runPromise(Deferred.succeed(released, undefined)),
        };
      },
      /** The generations begun and the reports made while the work ran. */
      during: async (work: () => Promise<unknown>) => {
        const [firstBegun, firstReport] = [begun.length, reports.length];
        await work();
        return { begun: begun.slice(firstBegun), reports: reports.slice(firstReport) };
      },
    };
  }
  const nothing = { begun: [], reports: [] };
  const landed = { delivery: { landed: true, active: false } };

  it('writes nothing for a landed status it already reported', async () => {
    const f = await landedJob();
    try {
      expect(await f.status()).toMatchObject(landed);
      expect(await f.status()).toMatchObject(landed);
      expect(
        await f.during(async () => {
          for (let poll = 0; poll < 5; poll++) expect(await f.status()).toMatchObject(landed);
        })
      ).toEqual(nothing);
    } finally {
      await f.close();
    }
  });

  it('reports a landed job once more after a restart', async () => {
    const store = controlledStore();
    const first = await landedJob(store);
    await first.status();
    await first.close();
    const { revision } = await Effect.runPromise(store.readControl());
    const f = await landedJob(store);
    try {
      const { reports } = await f.during(async () => {
        await f.status();
        await f.status();
      });
      expect(reports).toEqual([{ generation: expect.any(Number), controlRevision: revision }]);
      expect(await f.during(f.status)).toEqual(nothing);
    } finally {
      await f.close();
    }
  });

  it.each([
    { change: 'is released', next: { released: true } },
    { change: 'is cancelled', next: { cancelled: true } },
    { change: 'is no longer retired', next: { retirement: undefined } },
  ])('reports again when a reported job $change', async ({ next }) => {
    const f = await landedJob();
    try {
      await f.status();
      await f.status();
      expect(await f.during(f.status)).toEqual(nothing);
      await f.change(next);
      const { begun, reports } = await f.during(f.status);
      expect(begun.length).toBeGreaterThan(0);
      expect(reports.length).toBeGreaterThan(0);
      expect(reports.at(-1)?.controlRevision).toBe(
        (await Effect.runPromise(f.store.readControl())).revision
      );
    } finally {
      await f.close();
    }
  });

  it('dates a failed check with its own generation, then reports the recovered status', async () => {
    const f = await landedJob();
    try {
      await f.status();
      await f.status();
      f.failReads(true);
      const failed = await f.during(() =>
        expect(f.status()).rejects.toMatchObject({ operation: 'read-control' })
      );
      expect(failed.begun).toHaveLength(1);
      expect(failed.reports).toEqual([{ generation: failed.begun[0], error: 'read-control' }]);
      f.failReads(false);
      const recovered = await f.during(f.status);
      expect(recovered.reports).toEqual([
        { generation: recovered.begun[0], controlRevision: expect.any(Number) },
      ]);
      expect(await f.during(f.status)).toEqual(nothing);
    } finally {
      await f.close();
    }
  });

  it('reports the landing again after an uncertain send is accepted late', async () => {
    const f = await landedJob();
    try {
      f.state({ landed: false, accepted: true, idle: true, inspectFailed: false });
      const accept = f.holdAcceptance();
      const sending = f.status();
      await accept.reached();
      await f.change({
        retirement: {
          publication: {
            url: 'https://github.com/rafaeltab/wallpaperdb/pull/999',
            commit: 'b'.repeat(40),
          },
          execution: { threadId: 'owner', status: 'completed' },
        },
      });
      expect(await f.status()).toMatchObject(landed);
      await accept.release();
      await sending;
      const { reports } = await f.during(f.status);
      expect(reports).toHaveLength(1);
      expect(reports[0].error).toBeUndefined();
      expect(await f.during(f.status)).toEqual(nothing);
    } finally {
      await f.close();
    }
  });

  it('reports a launch rejected while the job is being observed', async () => {
    const store = controlledStore();
    await Effect.runPromise(
      store.reserve({
        id: 'unlaunched',
        actionId: 'implementation',
        issue: 757,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/757',
        branch: 'factory/unlaunched',
        base: 'a'.repeat(40),
        context: '',
        createdAt: 0,
        expectedStage: 'implementation',
      })
    );
    let checks = 0;
    const f = await landedJob({
      ...store,
      launchClaim: () => Effect.sync(() => (checks++ === 0 ? 'unclaimed' : 'rejected')),
    });
    try {
      expect(await f.status()).toMatchObject({
        launchRejected: true,
        execution: { kind: 'absent' },
      });
      expect(await f.during(f.status)).toEqual(nothing);
    } finally {
      await f.close();
    }
  });

  it('retries a landed report that could not be buffered', async () => {
    const f = await landedJob();
    try {
      await f.status();
      f.failReports(true);
      await expect(f.status()).rejects.toMatchObject({ operation: 'report-observation' });
      f.failReports(false);
      expect((await f.during(f.status)).reports).toHaveLength(1);
      expect(await f.during(f.status)).toEqual(nothing);
    } finally {
      await f.close();
    }
  });
});
