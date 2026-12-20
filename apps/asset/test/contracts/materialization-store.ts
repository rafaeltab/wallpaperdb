import { Effect, Exit } from 'effect';
import { expect, it, type TestOptions } from 'vitest';
import type {
  MaterializationStorePort,
  MaterializationWork,
  PendingWrite,
  TargetReport,
} from '../../src/capabilities/materialization/index.js';

export interface MaterializationStoreHarness {
  readonly port: MaterializationStorePort;
  /** Schedules reconciliation of the Asset the way Source acceptance does. */
  readonly schedule: (assetId: string) => Promise<void>;
  /** Records a stored output of the Asset, as a run that recorded it would have. */
  readonly recordOutput: (assetId: string, write: PendingWrite) => Promise<void>;
  /** Lets the Asset's running lease lapse, as when its worker crashes. */
  readonly expireLease: (assetId: string) => Promise<void>;
  /** Activates another materialization revision, as a replica restarting with it does. */
  readonly activate: (revision: string) => Promise<void>;
  /** The activated materialization revision; the store allows at most three attempts. */
  readonly revision: string;
  readonly close: () => Promise<void>;
}

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
const noOp = (target: string): TargetReport => ({
  target,
  outcome: { kind: 'source', sourceId: 'source_a' },
});

/** Claims until the given Asset is claimed; other contract Assets may share the store. */
async function claim(harness: MaterializationStoreHarness, assetId: string) {
  for (let index = 0; index < 20; index++) {
    const claimed = await run(harness.port.claim(harness.revision, 1));
    const work = claimed.find((item) => item.assetId === assetId);
    if (work) return work;
    for (const other of claimed)
      await run(harness.port.finished(other, harness.revision, { reports: [], settled: [] }));
    if (claimed.length === 0) return undefined;
  }
  return undefined;
}

export function materializationStoreContract(
  options: TestOptions,
  make: () => Promise<MaterializationStoreHarness>
) {
  const withHarness =
    (test: (harness: MaterializationStoreHarness) => Promise<void>) => async () => {
      const harness = await make();
      try {
        await test(harness);
      } finally {
        await harness.close();
      }
    };

  it(
    'leases scheduled work once and only under the active materialization revision',
    options,
    withHarness(async (harness) => {
      await harness.schedule('asset_lease');
      expect(await run(harness.port.claim('another-revision', 10))).toEqual([]);
      const work = await claim(harness, 'asset_lease');
      expect(work).toMatchObject({ assetId: 'asset_lease', attempts: 1 });
      expect(await claim(harness, 'asset_lease')).toBeUndefined();
    })
  );

  it(
    'reports settled outcomes by target and completes the work',
    options,
    withHarness(async (harness) => {
      await harness.schedule('asset_report');
      const work = await claim(harness, 'asset_report');
      if (!work) throw new Error('Expected work');
      const reports: TargetReport[] = [
        { target: 'b', outcome: { kind: 'inapplicable', reason: 'no-full-frame-source' } },
        {
          target: 'a',
          outcome: { kind: 'materialized', sourceId: 'source_a', materializedId: 'f'.repeat(64) },
        },
        { target: 'c', outcome: { kind: 'unqualified', reason: 'hdr' } },
      ];
      await run(harness.port.finished(work, harness.revision, { reports, settled: [] }));
      expect(await run(harness.port.outcomes('asset_report'))).toEqual([
        reports[1],
        reports[0],
        reports[2],
      ]);
      expect(await claim(harness, 'asset_report')).toBeUndefined();
      expect((await run(harness.port.pendingAlerts(['wallpaper']))).alerts).toEqual([]);
    })
  );

  it(
    'leaves work pending again when acceptance schedules it during a run',
    options,
    withHarness(async (harness) => {
      await harness.schedule('asset_again');
      const first = await claim(harness, 'asset_again');
      if (!first) throw new Error('Expected work');
      await harness.schedule('asset_again');
      await run(
        harness.port.finished(first, harness.revision, { reports: [noOp('a')], settled: [] })
      );
      expect(await claim(harness, 'asset_again')).toMatchObject({ attempts: 1 });
    })
  );

  it(
    'retries technical failures until the attempts are spent, then quarantines and alerts once',
    options,
    withHarness(async (harness) => {
      await harness.schedule('asset_failing');
      for (let attempt = 1; attempt <= 3; attempt++) {
        let work: MaterializationWork | undefined;
        for (let poll = 0; poll < 200 && !work; poll++) {
          work = await claim(harness, 'asset_failing');
          if (!work) await new Promise((resolve) => setImmediate(resolve));
        }
        expect(work).toMatchObject({ attempts: attempt });
        if (work) await run(harness.port.failed(work, harness.revision));
      }
      expect(await claim(harness, 'asset_failing')).toBeUndefined();
      const { alerts, unroutable } = await run(harness.port.pendingAlerts(['wallpaper']));
      const alert = alerts.find((item) => item.assetId === 'asset_failing');
      expect(alert).toMatchObject({ applicationId: 'wallpaper' });
      expect(unroutable).toBe(0);
      expect((await run(harness.port.pendingAlerts([]))).unroutable).toBeGreaterThanOrEqual(1);
      if (alert) await run(harness.port.alerted(alert));
      expect(
        (await run(harness.port.pendingAlerts(['wallpaper']))).alerts.some(
          (item) => item.assetId === 'asset_failing'
        )
      ).toBe(false);
    })
  );

  it(
    'quarantines work whose settlement reports a failed target',
    options,
    withHarness(async (harness) => {
      await harness.schedule('asset_persistent');
      const work = await claim(harness, 'asset_persistent');
      if (!work) throw new Error('Expected work');
      await run(
        harness.port.finished(work, harness.revision, {
          reports: [
            noOp('a'),
            { target: 'b', outcome: { kind: 'failed', reason: 'output-limit-exceeded' } },
          ],
          settled: [],
        })
      );
      expect(await claim(harness, 'asset_persistent')).toBeUndefined();
      expect(
        (await run(harness.port.pendingAlerts(['wallpaper']))).alerts.some(
          (item) => item.assetId === 'asset_persistent'
        )
      ).toBe(true);
    })
  );

  it(
    'waits for deferred work without spending an attempt',
    options,
    withHarness(async (harness) => {
      await harness.schedule('asset_deferred');
      const first = await claim(harness, 'asset_deferred');
      if (!first) throw new Error('Expected work');
      await run(harness.port.deferred(first, Date.now()));
      const second = await claim(harness, 'asset_deferred');
      expect(second).toMatchObject({ attempts: 1 });
      if (!second) throw new Error('Expected work');
      await run(harness.port.deferred(second, Date.now() + 60000));
      expect(await claim(harness, 'asset_deferred')).toBeUndefined();
    })
  );

  it(
    'keeps pending writes until a settlement names them and refuses a stale lease',
    options,
    withHarness(async (harness) => {
      await harness.schedule('asset_writes');
      const work = await claim(harness, 'asset_writes');
      if (!work) throw new Error('Expected work');
      const kept = { sourceId: 'source_a', materializedId: 'a'.repeat(64) };
      const settled = { sourceId: 'source_a', materializedId: 'b'.repeat(64) };
      await run(harness.port.writing(work, kept));
      await run(harness.port.writing(work, settled));
      await run(harness.port.writing(work, settled));
      await run(harness.port.renew(work));
      await run(
        harness.port.finished(work, harness.revision, {
          reports: [noOp('a')],
          settled: [settled.materializedId],
        })
      );
      expect(await run(harness.port.pendingWrites(work))).toEqual([kept]);
      const stale = { ...work, leaseId: 'stale' };
      expect(Exit.isFailure(await Effect.runPromiseExit(harness.port.renew(stale)))).toBe(true);
      expect(Exit.isFailure(await Effect.runPromiseExit(harness.port.writing(stale, kept)))).toBe(
        true
      );
      await run(harness.port.finished(stale, harness.revision, { reports: [], settled: [] }));
      expect(await run(harness.port.outcomes('asset_writes'))).toEqual([noOp('a')]);
    })
  );

  it(
    'reclaims work after its worker crashes and fences the abandoned lease',
    options,
    withHarness(async (harness) => {
      await harness.schedule('asset_crash');
      const abandoned = await claim(harness, 'asset_crash');
      if (!abandoned) throw new Error('Expected work');
      expect(await claim(harness, 'asset_crash')).toBeUndefined();
      await harness.expireLease('asset_crash');
      const replay = await claim(harness, 'asset_crash');
      expect(replay).toMatchObject({ assetId: 'asset_crash', attempts: 2 });
      expect(Exit.isFailure(await Effect.runPromiseExit(harness.port.renew(abandoned)))).toBe(true);
      if (!replay) throw new Error('Expected replay');
      await run(
        harness.port.finished(replay, harness.revision, { reports: [noOp('a')], settled: [] })
      );
      expect(await run(harness.port.outcomes('asset_crash'))).toEqual([noOp('a')]);
    })
  );

  it(
    'gives work rescheduled during its final attempt a fresh attempt after its worker crashes',
    options,
    withHarness(async (harness) => {
      await harness.schedule('asset_rescheduled');
      for (let attempt = 1; attempt < 3; attempt++) {
        expect(await claim(harness, 'asset_rescheduled')).toMatchObject({ attempts: attempt });
        await harness.expireLease('asset_rescheduled');
      }
      expect(await claim(harness, 'asset_rescheduled')).toMatchObject({ attempts: 3 });
      await harness.schedule('asset_rescheduled');
      await harness.expireLease('asset_rescheduled');
      expect(await claim(harness, 'asset_rescheduled')).toMatchObject({ attempts: 1 });
    })
  );
  it(
    'retires recorded outputs into pending writes and runs unfinished work again',
    options,
    withHarness(async (harness) => {
      await harness.schedule('asset_retire');
      const retired = { sourceId: 'source_old', materializedId: 'c'.repeat(64) };
      const other = { sourceId: 'source_old', materializedId: 'd'.repeat(64) };
      await harness.recordOutput('asset_retire', retired);
      await harness.recordOutput('asset_retire', other);
      const work = await claim(harness, 'asset_retire');
      if (!work) throw new Error('Expected work');
      expect(
        await run(
          harness.port.retire(work, harness.revision, [retired.materializedId, 'e'.repeat(64)])
        )
      ).toEqual([retired]);
      expect(
        await run(harness.port.retire(work, harness.revision, [retired.materializedId]))
      ).toEqual([]);
      expect(await run(harness.port.pendingWrites(work))).toEqual([retired]);
      await run(
        harness.port.finished(work, harness.revision, {
          reports: [noOp('a')],
          settled: [retired.materializedId],
          unfinished: true,
        })
      );
      const next = await claim(harness, 'asset_retire');
      expect(next).toMatchObject({ attempts: 1 });
      if (!next) throw new Error('Expected unfinished work');
      expect(await run(harness.port.pendingWrites(next))).toEqual([]);
      expect(
        await run(harness.port.retire(next, harness.revision, [other.materializedId]))
      ).toEqual([other]);
      expect(
        Exit.isFailure(
          await Effect.runPromiseExit(
            harness.port.retire({ ...next, leaseId: 'stale' }, harness.revision, [
              other.materializedId,
            ])
          )
        )
      ).toBe(true);
    })
  );

  it(
    'leaves retirement to the newer run once the Asset is scheduled again',
    options,
    withHarness(async (harness) => {
      await harness.schedule('asset_retire_again');
      const output = { sourceId: 'source_old', materializedId: 'f'.repeat(64) };
      await harness.recordOutput('asset_retire_again', output);
      const work = await claim(harness, 'asset_retire_again');
      if (!work) throw new Error('Expected work');
      await harness.schedule('asset_retire_again');
      expect(
        await run(harness.port.retire(work, harness.revision, [output.materializedId]))
      ).toEqual([]);
      expect(await run(harness.port.pendingWrites(work))).toEqual([]);
      await run(harness.port.finished(work, harness.revision, { reports: [], settled: [] }));
      const newer = await claim(harness, 'asset_retire_again');
      if (!newer) throw new Error('Expected newer work');
      expect(
        await run(harness.port.retire(newer, harness.revision, [output.materializedId]))
      ).toEqual([output]);
    })
  );

  it(
    'leaves retirement to the active configuration once another revision is activated',
    options,
    withHarness(async (harness) => {
      await harness.schedule('asset_retire_superseded');
      const output = { sourceId: 'source_old', materializedId: 'a'.repeat(64) };
      await harness.recordOutput('asset_retire_superseded', output);
      const work = await claim(harness, 'asset_retire_superseded');
      if (!work) throw new Error('Expected work');
      await harness.activate('another-revision');
      try {
        expect(
          await run(harness.port.retire(work, harness.revision, [output.materializedId]))
        ).toEqual([]);
        expect(await run(harness.port.pendingWrites(work))).toEqual([]);
      } finally {
        await harness.activate(harness.revision);
      }
      expect(
        await run(harness.port.retire(work, harness.revision, [output.materializedId]))
      ).toEqual([output]);
    })
  );
}
