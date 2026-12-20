import { randomUUID } from 'node:crypto';
import { expect, it, type TestOptions } from 'vitest';
import type { RunWork } from '../../src/capabilities/bulk-generation/index.js';
import {
  claimedRun,
  claimRun,
  dispatchAll,
  planned,
  start,
  started,
} from './bulk-generation-runs.js';
import { type BulkGenerationStoreHarness, run, uniqueType } from './bulk-generation-store.js';

const control = (
  harness: BulkGenerationStoreHarness,
  operation: 'pause' | 'resume',
  runId: string,
  key = randomUUID()
) =>
  run(
    harness.port[operation]({
      runId,
      idempotencyKey: key,
      request: `${operation}:${runId}`,
    })
  );
const stateOf = async (harness: BulkGenerationStoreHarness, runId: string) =>
  (await run(harness.port.readRun(runId, 10)))?.run.state;
/** Dispatches only the first population Asset. */
async function dispatchFirst(harness: BulkGenerationStoreHarness, work: RunWork) {
  const [head] = await run(harness.port.population(work, 1));
  if (!head) throw new Error('Expected a population Asset');
  const result = await run(
    harness.port.dispatch(work, {
      cursor: head.position,
      assetIds: [head.assetId],
      skipped: 0,
      done: false,
    })
  );
  return { ...result, head };
}

/** Pause and resume cases of the bulk generation store contract. */
export function bulkGenerationControlContract(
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
    'stops dispatching a paused run, and pauses it once its running files finish',
    options,
    withHarness(async (harness) => {
      const type = uniqueType();
      await harness.addAsset(type);
      await harness.addAsset(type);
      const runInfo = await started(harness, { kind: 'asset-types', assetTypes: [type] });
      const { work, head } = await dispatchFirst(harness, await claimedRun(harness, runInfo.runId));
      expect(await control(harness, 'pause', runInfo.runId)).toMatchObject({
        kind: 'changed',
        run: { state: 'pausing' },
      });
      const stopped = await run(
        harness.port.dispatch(work, {
          cursor: runInfo.highWaterMark,
          assetIds: (await run(harness.port.population(work, 100))).map((a) => a.assetId),
          skipped: 0,
          done: true,
        })
      );
      expect(stopped).toMatchObject({ finished: true, work: { cursor: head.position } });
      const pausing = await claimedRun(harness, runInfo.runId);
      expect(pausing).toMatchObject({ state: 'pausing', running: 1 });
      const waiting = await run(harness.port.settle(pausing));
      expect(waiting).toMatchObject({ settled: 0, finished: false });
      expect(await stateOf(harness, runInfo.runId)).toBe('pausing');
      await harness.finishGeneration(head.assetId);
      expect(await run(harness.port.settle(waiting.work))).toMatchObject({
        settled: 1,
        finished: true,
      });
      expect(await run(harness.port.readRun(runInfo.runId, 10))).toMatchObject({
        run: { state: 'paused', cursor: head.position, progress: { dispatched: 1, completed: 1 } },
        running: [],
      });
      expect(await claimRun(harness, runInfo.runId)).toBeUndefined();
    })
  );

  it(
    'resumes a paused run from its durable cursor without dispatching a file twice',
    options,
    withHarness(async (harness) => {
      const type = uniqueType();
      await harness.addAsset(type);
      const second = await harness.addAsset(type);
      const runInfo = await started(harness, { kind: 'asset-types', assetTypes: [type] });
      const first = await dispatchFirst(harness, await claimedRun(harness, runInfo.runId));
      await control(harness, 'pause', runInfo.runId);
      await harness.finishGeneration(first.head.assetId);
      await run(harness.port.settle(first.work));
      expect(await control(harness, 'resume', runInfo.runId)).toMatchObject({
        kind: 'changed',
        run: { state: 'running', cursor: first.head.position },
      });
      const resumed = await claimedRun(harness, runInfo.runId);
      expect(resumed).toMatchObject({ state: 'running', cursor: first.head.position, running: 0 });
      expect((await run(harness.port.population(resumed, 100))).map((a) => a.assetId)).toEqual([
        second,
      ]);
      expect(await control(harness, 'resume', runInfo.runId)).toMatchObject({
        kind: 'unchanged',
        run: { state: 'running' },
      });
      expect((await dispatchAll(harness, resumed)).work.running).toBe(1);
      expect((await run(harness.port.readRun(runInfo.runId, 10)))?.run.progress).toMatchObject({
        dispatched: 2,
        completed: 1,
      });
    })
  );

  it(
    'pauses a run with nothing running at once, and replays or changes nothing when repeated',
    options,
    withHarness(async (harness) => {
      const runInfo = await started(harness, { kind: 'asset-types', assetTypes: [uniqueType()] });
      const key = randomUUID();
      const paused = await control(harness, 'pause', runInfo.runId, key);
      expect(paused).toMatchObject({ kind: 'changed', run: { state: 'paused' } });
      expect(await control(harness, 'pause', runInfo.runId, key)).toEqual({
        kind: 'replayed',
        run: paused.kind === 'changed' ? paused.run : undefined,
      });
      expect(await control(harness, 'pause', runInfo.runId)).toMatchObject({
        kind: 'unchanged',
        run: { state: 'paused' },
      });
      expect(await control(harness, 'resume', runInfo.runId, key)).toEqual({
        kind: 'idempotency-conflict',
      });
      expect(await control(harness, 'resume', runInfo.runId)).toMatchObject({
        kind: 'changed',
        run: { state: 'planned' },
      });
      // A replay shows the run as it is now.
      expect(await control(harness, 'pause', runInfo.runId, key)).toMatchObject({
        kind: 'replayed',
        run: { state: 'planned' },
      });
    })
  );

  it(
    'keeps a paused run blocking overlapping starts',
    options,
    withHarness(async (harness) => {
      const type = uniqueType();
      await harness.addAsset(type);
      const scope = { kind: 'asset-types', assetTypes: [type] } as const;
      const runInfo = await started(harness, scope);
      await control(harness, 'pause', runInfo.runId);
      const plan = await planned(harness, scope);
      expect(await start(harness, plan.planId)).toEqual({
        kind: 'overlapping-run',
        runId: runInfo.runId,
      });
    })
  );

  it(
    'pauses a run that dispatched every page once its files finish, and completes it on resume',
    options,
    withHarness(async (harness) => {
      const type = uniqueType();
      const assetId = await harness.addAsset(type);
      const runInfo = await started(harness, { kind: 'asset-types', assetTypes: [type] });
      const dispatched = await dispatchAll(harness, await claimedRun(harness, runInfo.runId));
      await control(harness, 'pause', runInfo.runId);
      await harness.finishGeneration(assetId);
      expect(await run(harness.port.settle(dispatched.work))).toMatchObject({ finished: true });
      expect(await stateOf(harness, runInfo.runId)).toBe('paused');
      await control(harness, 'resume', runInfo.runId);
      const resumed = await claimedRun(harness, runInfo.runId);
      expect(await run(harness.port.settle(resumed))).toMatchObject({ finished: true });
      expect(await stateOf(harness, runInfo.runId)).toBe('completed');
    })
  );

  it(
    'never resumes a run that needs a replan, even after its revision returns',
    options,
    withHarness(async (harness) => {
      const runInfo = await started(harness, { kind: 'asset-types', assetTypes: [uniqueType()] });
      await control(harness, 'pause', runInfo.runId);
      await harness.activate('another-revision');
      await harness.activate(harness.revision);
      expect(await control(harness, 'resume', runInfo.runId)).toEqual({ kind: 'needs-replan' });
      expect(await control(harness, 'pause', runInfo.runId)).toEqual({ kind: 'needs-replan' });
      expect(await stateOf(harness, runInfo.runId)).toBe('needs-replan');
    })
  );

  it(
    'rejects controls of an unknown or finished run',
    options,
    withHarness(async (harness) => {
      expect(await control(harness, 'pause', 'run_unknown')).toEqual({ kind: 'run-not-found' });
      const runInfo = await started(harness, { kind: 'asset-types', assetTypes: [uniqueType()] });
      await dispatchAll(harness, await claimedRun(harness, runInfo.runId));
      expect(await stateOf(harness, runInfo.runId)).toBe('completed');
      expect(await control(harness, 'pause', runInfo.runId)).toEqual({ kind: 'run-finished' });
      expect(await control(harness, 'resume', runInfo.runId)).toEqual({ kind: 'run-finished' });
    })
  );
}
