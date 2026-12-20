import { randomUUID } from 'node:crypto';
import { Effect, Exit } from 'effect';
import { expect, it, type TestOptions } from 'vitest';
import type {
  FileFailure,
  PlanScope,
  RunWork,
} from '../../src/capabilities/bulk-generation/index.js';
import {
  type BulkGenerationStoreHarness,
  claim,
  create,
  run,
  uniqueType,
} from './bulk-generation-store.js';

/** A planned plan over the scope. */
export async function planned(harness: BulkGenerationStoreHarness, scope: PlanScope) {
  const plan = await create(harness, scope);
  const work = await claim(harness, plan.planId);
  if (!work) throw new Error('Expected the plan to be claimed');
  const population = await run(harness.port.population(work, 100));
  await run(
    harness.port.record(work, {
      cursor: work.highWaterMark,
      assets: population.length,
      summaries: [],
      done: true,
    })
  );
  return plan;
}
export async function start(
  harness: BulkGenerationStoreHarness,
  planId: string,
  key = randomUUID()
) {
  return run(
    harness.port.start({
      runId: `run_${randomUUID()}`,
      planId,
      idempotencyKey: key,
      request: `start:${planId}`,
    })
  );
}
export async function started(harness: BulkGenerationStoreHarness, scope: PlanScope) {
  const plan = await planned(harness, scope);
  const outcome = await start(harness, plan.planId);
  if (outcome.kind !== 'started') throw new Error(`Expected a run, got ${outcome.kind}`);
  return outcome.run;
}
/** Claims until the given run is claimed. Other runs stay leased, so they are skipped. */
export async function claimRun(harness: BulkGenerationStoreHarness, runId: string) {
  for (let index = 0; index < 50; index++) {
    const work = await run(harness.port.claimRun(harness.revision));
    if (!work) return undefined;
    if (work.runId === runId) return work;
  }
  return undefined;
}
export async function claimedRun(harness: BulkGenerationStoreHarness, runId: string) {
  const work = await claimRun(harness, runId);
  if (!work) throw new Error('Expected the run to be claimed');
  return work;
}
/** Dispatches the whole remaining population at once. */
export async function dispatchAll(harness: BulkGenerationStoreHarness, work: RunWork) {
  const page = await run(harness.port.population(work, 100));
  return run(
    harness.port.dispatch(work, {
      cursor: page.at(-1)?.position ?? work.cursor,
      assetIds: page.map((asset) => asset.assetId),
      skipped: 0,
      done: true,
    })
  );
}
/** Run cases of the bulk generation store contract. */
export function bulkGenerationRunContract(
  options: TestOptions,
  make: () => Promise<BulkGenerationStoreHarness>
) {
  const withHarness =
    (test: (harness: BulkGenerationStoreHarness) => Promise<void>) => async () => {
      const harness = await make();
      try {
        await test(harness);
      } finally {
        await harness.close();
      }
    };

  it(
    'starts a planned plan once, bound to its revision, scope and high-water mark',
    options,
    withHarness(async (harness) => {
      const type = uniqueType();
      await harness.addAsset(type);
      await harness.addAsset(type);
      const plan = await planned(harness, { kind: 'asset-types', assetTypes: [type] });
      const key = randomUUID();
      const first = await start(harness, plan.planId, key);
      if (first.kind !== 'started') throw new Error('Expected a run');
      expect(first.run).toMatchObject({
        planId: plan.planId,
        revision: plan.revision,
        scope: plan.scope,
        highWaterMark: plan.highWaterMark,
        state: 'planned',
        cursor: 0,
        progress: { assets: 2, dispatched: 0, skipped: 0, completed: 0, failed: 0 },
      });
      expect(await start(harness, plan.planId, key)).toEqual({ kind: 'replayed', run: first.run });
      expect(await start(harness, plan.planId)).toEqual({
        kind: 'already-started',
        run: first.run,
      });
      expect(await run(harness.port.runOf(plan.planId))).toBe(first.run.runId);
    })
  );

  it(
    'rejects a different request under a used start key',
    options,
    withHarness(async (harness) => {
      const key = randomUUID();
      const first = await planned(harness, { kind: 'asset-types', assetTypes: [uniqueType()] });
      const second = await planned(harness, { kind: 'asset-types', assetTypes: [uniqueType()] });
      expect((await start(harness, first.planId, key)).kind).toBe('started');
      expect(await start(harness, second.planId, key)).toEqual({ kind: 'idempotency-conflict' });
    })
  );

  it(
    'starts only a planned plan of the active revision',
    options,
    withHarness(async (harness) => {
      const planning = await create(harness, { kind: 'asset-types', assetTypes: [uniqueType()] });
      expect(await start(harness, planning.planId)).toEqual({ kind: 'plan-not-ready' });
      expect(await start(harness, 'plan_unknown')).toEqual({ kind: 'plan-not-found' });
      const plan = await planned(harness, { kind: 'asset-types', assetTypes: [uniqueType()] });
      await harness.activate('another-revision');
      try {
        expect(await start(harness, plan.planId)).toEqual({ kind: 'configuration-changed' });
      } finally {
        await harness.activate(harness.revision);
      }
    })
  );

  it(
    'refuses a run whose scope shares an Asset with an unfinished run',
    options,
    withHarness(async (harness) => {
      const type = uniqueType();
      const shared = await harness.addAsset(type);
      const other = await harness.addAsset(uniqueType());
      const first = await started(harness, { kind: 'asset-types', assetTypes: [type] });
      for (const scope of [
        { kind: 'asset-types', assetTypes: [type, uniqueType()] },
        { kind: 'asset-ids', assetIds: [other, shared] },
      ] as const) {
        const plan = await planned(harness, scope);
        expect(await start(harness, plan.planId)).toEqual({
          kind: 'overlapping-run',
          runId: first.runId,
        });
      }
      const explicit = await started(harness, { kind: 'asset-ids', assetIds: [other] });
      const sameAsset = await planned(harness, { kind: 'asset-ids', assetIds: [other] });
      expect(await start(harness, sameAsset.planId)).toEqual({
        kind: 'overlapping-run',
        runId: explicit.runId,
      });
    })
  );

  it(
    'starts an overlapping plan once the earlier run finished',
    options,
    withHarness(async (harness) => {
      const type = uniqueType();
      const first = await started(harness, { kind: 'asset-types', assetTypes: [type] });
      const work = await claimedRun(harness, first.runId);
      expect((await dispatchAll(harness, work)).finished).toBe(true);
      const plan = await planned(harness, { kind: 'asset-types', assetTypes: [type] });
      expect((await start(harness, plan.planId)).kind).toBe('started');
    })
  );

  it(
    'dispatches each Asset once, counts the rest skipped, and settles finished generation',
    options,
    withHarness(async (harness) => {
      const type = uniqueType();
      const done = await harness.addAsset(type);
      const quiet = await harness.addAsset(type);
      const failing = await harness.addAsset(type);
      const runInfo = await started(harness, { kind: 'asset-types', assetTypes: [type] });
      const work = await claimedRun(harness, runInfo.runId);
      const page = await run(harness.port.population(work, 100));
      const dispatched = await run(
        harness.port.dispatch(work, {
          cursor: page.at(-1)?.position ?? 0,
          assetIds: [done, failing],
          skipped: 1,
          done: true,
        })
      );
      expect(dispatched).toMatchObject({
        finished: false,
        work: { running: 2, exhausted: true, cursor: page.at(-1)?.position },
      });
      await harness.finishGeneration(done);
      const failure: FileFailure = {
        kind: 'targets',
        targets: [{ target: 'target-a', reason: 'output-limit-exceeded' }],
      };
      await harness.finishGeneration(failing, failure);
      const settled = await run(harness.port.settle(dispatched.work));
      expect(settled).toMatchObject({ settled: 2, finished: true });
      const read = await run(harness.port.readRun(runInfo.runId, 10));
      expect(read).toMatchObject({
        run: {
          state: 'completed-with-failures',
          finishedAt: expect.any(Date),
          progress: { assets: 3, dispatched: 2, skipped: 1, completed: 1, failed: 1 },
        },
        running: [],
        failures: [{ assetId: failing, failedAt: expect.any(Date), failure }],
      });
      expect(read?.failures.map((item) => item.assetId)).not.toContain(quiet);
    })
  );

  it(
    'keeps a file running until generation scheduled after dispatch finishes',
    options,
    withHarness(async (harness) => {
      const type = uniqueType();
      const assetId = await harness.addAsset(type);
      const runInfo = await started(harness, { kind: 'asset-types', assetTypes: [type] });
      const dispatched = await dispatchAll(harness, await claimedRun(harness, runInfo.runId));
      await harness.reschedule(assetId);
      const pending = await run(harness.port.settle(dispatched.work));
      expect(pending).toMatchObject({ settled: 0, finished: false, work: { running: 1 } });
      const read = await run(harness.port.readRun(runInfo.runId, 10));
      expect(read?.running).toEqual([{ assetId, dispatchedAt: expect.any(Date) }]);
      await harness.finishGeneration(assetId);
      expect(await run(harness.port.settle(pending.work))).toMatchObject({
        settled: 1,
        finished: true,
      });
      expect((await run(harness.port.readRun(runInfo.runId, 10)))?.run.state).toBe('completed');
    })
  );

  it(
    'reports a quarantine without failed targets as exhausted',
    options,
    withHarness(async (harness) => {
      const type = uniqueType();
      const assetId = await harness.addAsset(type);
      const runInfo = await started(harness, { kind: 'asset-types', assetTypes: [type] });
      const dispatched = await dispatchAll(harness, await claimedRun(harness, runInfo.runId));
      await harness.finishGeneration(assetId, { kind: 'exhausted' });
      await run(harness.port.settle(dispatched.work));
      expect((await run(harness.port.readRun(runInfo.runId, 10)))?.failures).toEqual([
        { assetId, failedAt: expect.any(Date), failure: { kind: 'exhausted' } },
      ]);
    })
  );

  it(
    'never dispatches a deleted Asset or an Asset twice, and refuses a moved cursor',
    options,
    withHarness(async (harness) => {
      const type = uniqueType();
      const kept = await harness.addAsset(type);
      const deleted = await harness.addAsset(type);
      const runInfo = await started(harness, { kind: 'asset-types', assetTypes: [type] });
      await harness.deleteAsset(deleted);
      const work = await claimedRun(harness, runInfo.runId);
      const [head] = await run(harness.port.population(work, 1));
      const cursor = head?.position ?? 0;
      const page = { cursor, assetIds: [kept, deleted], skipped: 0, done: false };
      const first = await run(harness.port.dispatch(work, page));
      expect(first.work).toMatchObject({ running: 1, cursor });
      expect(Exit.isFailure(await Effect.runPromiseExit(harness.port.dispatch(work, page)))).toBe(
        true
      );
      const again = await run(
        harness.port.dispatch(first.work, {
          ...page,
          assetIds: [kept],
          cursor: runInfo.highWaterMark,
        })
      );
      expect(again.work.running).toBe(1);
      expect((await run(harness.port.readRun(runInfo.runId, 10)))?.run.progress).toMatchObject({
        dispatched: 1,
        skipped: 2,
      });
    })
  );

  it(
    'claims runs only under the active revision, and one holder at a time',
    options,
    withHarness(async (harness) => {
      const runInfo = await started(harness, { kind: 'asset-types', assetTypes: [uniqueType()] });
      expect(await run(harness.port.claimRun('another-revision'))).toBeUndefined();
      await claimedRun(harness, runInfo.runId);
      expect(await claimRun(harness, runInfo.runId)).toBeUndefined();
    })
  );

  it(
    'needs a replan once another revision activates, even after it changes back, and stops blocking overlapping starts',
    options,
    withHarness(async (harness) => {
      const type = uniqueType();
      await harness.addAsset(type);
      const scope = { kind: 'asset-types', assetTypes: [type] } as const;
      const stopped = await started(harness, scope);
      const finished = await started(harness, { kind: 'asset-types', assetTypes: [uniqueType()] });
      expect((await dispatchAll(harness, await claimedRun(harness, finished.runId))).finished).toBe(
        true
      );
      await harness.activate('another-revision');
      await harness.activate(harness.revision);
      expect((await run(harness.port.readRun(stopped.runId, 10)))?.run.state).toBe('needs-replan');
      expect((await run(harness.port.readRun(finished.runId, 10)))?.run.state).toBe('completed');
      expect(await claimRun(harness, stopped.runId)).toBeUndefined();
      const replanned = await planned(harness, scope);
      expect((await start(harness, replanned.planId)).kind).toBe('started');
    })
  );

  it(
    'settles the files a run was generating when it needed a replan, without dispatching more',
    options,
    withHarness(async (harness) => {
      const type = uniqueType();
      const first = await harness.addAsset(type);
      await harness.addAsset(type);
      const runInfo = await started(harness, { kind: 'asset-types', assetTypes: [type] });
      const work = await claimedRun(harness, runInfo.runId);
      const [head] = await run(harness.port.population(work, 1));
      const dispatched = await run(
        harness.port.dispatch(work, {
          cursor: head?.position ?? 0,
          assetIds: [first],
          skipped: 0,
          done: false,
        })
      );
      await run(harness.port.releaseRun(dispatched.work));
      await harness.activate('another-revision');
      await harness.activate(harness.revision);
      await harness.finishGeneration(first);
      const settling = await claimedRun(harness, runInfo.runId);
      expect(settling).toMatchObject({ state: 'needs-replan', running: 1 });
      expect(await run(harness.port.settle(settling))).toMatchObject({
        settled: 1,
        finished: true,
      });
      expect(await claimRun(harness, runInfo.runId)).toBeUndefined();
      expect(await run(harness.port.readRun(runInfo.runId, 10))).toMatchObject({
        run: {
          state: 'needs-replan',
          cursor: head?.position,
          progress: { dispatched: 1, completed: 1 },
        },
        running: [],
      });
    })
  );

  it(
    'refuses work under a lost run lease and lets the new holder continue from the cursor',
    options,
    withHarness(async (harness) => {
      const type = uniqueType();
      const first = await harness.addAsset(type);
      const second = await harness.addAsset(type);
      const runInfo = await started(harness, { kind: 'asset-types', assetTypes: [type] });
      const stale = await claimedRun(harness, runInfo.runId);
      const [head] = await run(harness.port.population(stale, 1));
      const progressed = await run(
        harness.port.dispatch(stale, {
          cursor: head?.position ?? 0,
          assetIds: [first],
          skipped: 0,
          done: false,
        })
      );
      await harness.expireRunLease(runInfo.runId);
      const current = await claimedRun(harness, runInfo.runId);
      expect(current).toMatchObject({ cursor: head?.position, running: 1, exhausted: false });
      expect(
        Exit.isFailure(await Effect.runPromiseExit(harness.port.settle(progressed.work)))
      ).toBe(true);
      expect((await run(harness.port.population(current, 100))).map((a) => a.assetId)).toEqual([
        second,
      ]);
    })
  );

  it(
    'makes a released run claimable again at once',
    options,
    withHarness(async (harness) => {
      const runInfo = await started(harness, { kind: 'asset-types', assetTypes: [uniqueType()] });
      await run(harness.port.releaseRun(await claimedRun(harness, runInfo.runId)));
      expect(await claimRun(harness, runInfo.runId)).toMatchObject({ runId: runInfo.runId });
    })
  );

  it(
    'alerts each failed file once through its Asset application',
    options,
    withHarness(async (harness) => {
      const type = uniqueType();
      const routed = await harness.addAsset(type, [], 'wallpaper');
      const unroutable = await harness.addAsset(type, [], 'unrouted');
      const runInfo = await started(harness, { kind: 'asset-types', assetTypes: [type] });
      const dispatched = await dispatchAll(harness, await claimedRun(harness, runInfo.runId));
      await harness.finishGeneration(routed, { kind: 'exhausted' });
      await harness.finishGeneration(unroutable, { kind: 'exhausted' });
      await run(harness.port.settle(dispatched.work));
      const pending = await run(harness.port.pendingAlerts(['wallpaper']));
      const own = pending.alerts.filter((alert) => alert.runId === runInfo.runId);
      expect(own).toEqual([
        {
          runId: runInfo.runId,
          assetId: routed,
          applicationId: 'wallpaper',
          notificationId: expect.any(String),
        },
      ]);
      expect(pending.unroutable).toBeGreaterThanOrEqual(1);
      for (const alert of own) await run(harness.port.alerted(alert));
      const after = await run(harness.port.pendingAlerts(['wallpaper']));
      expect(after.alerts.filter((alert) => alert.runId === runInfo.runId)).toEqual([]);
    })
  );

  it(
    'shows at most the requested running files, and reports an unknown run as absent',
    options,
    withHarness(async (harness) => {
      const type = uniqueType();
      for (let index = 0; index < 3; index++) await harness.addAsset(type);
      const runInfo = await started(harness, { kind: 'asset-types', assetTypes: [type] });
      await dispatchAll(harness, await claimedRun(harness, runInfo.runId));
      expect((await run(harness.port.readRun(runInfo.runId, 2)))?.running).toHaveLength(2);
      expect(await run(harness.port.readRun('run_unknown', 2))).toBeUndefined();
    })
  );
}
