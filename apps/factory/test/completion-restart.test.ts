import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { fileStore, fileScheduleStore } from '@wallpaperdb/factory-adapter-store';
import type { StartResult } from '@wallpaperdb/factory-capabilities/job';
import { completionFixture } from '@wallpaperdb/factory-test-fixtures';
// classification/uncertain: service-composition/integration — every test here: capability exercised with real git, stores and fake CLI processes; capability permits only unit, so is service-composition right or should this be driven-adapter/integration?
import { serviceCompositionTests } from '@wallpaperdb/factory-test-fixtures';

it.each([undefined, 1000])(
  'persists retirement run identity independently of observed timing metadata: %s',
  serviceCompositionTests,
  async (runStartedAt) => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-run-metadata-'));
    const f = await completionFixture(0, fileStore(directory));
    try {
      f.state({
        idle: true,
        observationStatus: 'completed',
        landed: true,
        run: 2,
        runStartedAt,
      });
      const status = await f.status();
      expect(status).toMatchObject({ delivery: { landed: true } });
      const control = await Effect.runPromise(fileStore(directory).readControl());
      expect(control.retirement?.execution.run).toEqual({ id: 'run-2', ordinal: 2 });
    } finally {
      await f.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it.each([
  { status: 'completed', landed: true, active: false, releases: [757] },
  { status: 'running', landed: false, active: true, releases: [] },
])(
  'uses the current $status execution snapshot before persisting retirement',
  serviceCompositionTests,
  async (current) => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-retirement-execution-race-'));
    const f = await completionFixture(3, fileStore(directory));
    try {
      for (let index = 0; index < 3; index++) {
        f.state({ accepted: true, idle: true, observationStatus: 'completed' });
        await f.status();
      }
      f.state({
        accepted: true,
        idle: true,
        observationStatus: 'running',
        observationAfterInspection: current.status,
        landed: true,
      });
      expect(await f.status()).toMatchObject({
        execution: { status: current.status },
        delivery: { landed: current.landed, active: current.active },
      });
      const control = await Effect.runPromise(fileStore(directory).readControl());
      if (current.landed)
        expect(control).toMatchObject({ retirement: { execution: { status: current.status } } });
      else expect(control.retirement).toBeUndefined();
      expect(f.releases).toEqual(current.releases);
    } finally {
      await f.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it(
  'retains verified landing through SQLite reopen without requiring retired observations',
  serviceCompositionTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-landed-retirement-'));
    let f = await completionFixture(3, fileStore(directory));
    try {
      f.state({
        observationStatus: 'completed',
        landed: true,
        lifecycle: 'Linked issue closed; project Done',
      });
      expect(await f.status()).toMatchObject({
        delivery: {
          landed: true,
          active: false,
          pr: { lifecycle: 'Linked issue closed; project Done' },
        },
      });
      await f.close();
      f = await completionFixture(3, fileStore(directory));
      f.state({ managedIdle: false, publicationUnavailable: true, inspectFailed: true });
      expect(await f.status()).toMatchObject({
        delivery: {
          landed: true,
          active: false,
          pr: { lifecycle: 'Linked issue closed; project Done' },
        },
      });
      expect(f.sends).toEqual([]);
    } finally {
      await f.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it.each([false, true])(
  'retains a confirmed launch before discovery, available=%s, through SQLite reopen',
  serviceCompositionTests,
  async (discoveryAvailable) => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-launch-ownership-'));
    const f = await completionFixture(3, fileStore(directory), undefined, undefined, {
      threadId: 'owner',
      discoveryAvailable,
    });
    try {
      expect(await f.status()).toMatchObject({ execution: { kind: 'found', threadId: 'owner' } });
      await f.close();
      const reopened = fileStore(directory);
      expect(await Effect.runPromise(reopened.readControl())).toMatchObject({
        ownership: { threadId: 'owner' },
      });
      expect(await Effect.runPromise(reopened.readStage(0))).toMatchObject({
        stage: 'implementation',
        threadId: 'owner',
      });
      expect(await Effect.runPromise(reopened.readStage(1))).toBeNull();
      expect(await Effect.runPromise(reopened.claimLaunch())).toBe(false);
    } finally {
      await f.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it.each(['publication', 'babysitting'])(
  'retains ownership during %s without requiring readiness, through a store reopen',
  serviceCompositionTests,
  async (stage) => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-ownership-restart-'));
    const store = fileStore(directory);
    const f = await completionFixture(3, store);
    try {
      for (let index = 0; index < (stage === 'publication' ? 2 : 3); index++) {
        f.state({ accepted: true, idle: true });
        await f.status();
      }
      f.state({ accepted: stage !== 'publication', idle: stage !== 'publication', failed: true });
      await f.status();
      await f.close();
      expect(await Effect.runPromise(fileStore(directory).readControl())).toMatchObject({
        ownership: {
          threadId: 'owner',
          prUrl: 'https://github.com/rafaeltab/wallpaperdb/pull/999',
        },
      });
    } finally {
      await f.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it(
  'recovers the pending reconciliation once and retains exhaustion across fresh runtimes and stores',
  serviceCompositionTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-completion-restart-'));
    let f = await completionFixture(1, fileStore(directory));
    try {
      f.state({ idle: true });
      const pending = await f.status();
      expect(pending).toMatchObject({ reconciliation: { attempts: 1, limit: 1 } });
      expect(f.sends).toHaveLength(0);
      await f.close();
      f = await completionFixture(1, fileStore(directory));
      f.state({ idle: true });
      await f.status();
      expect(f.sends).toHaveLength(1);
      expect(f.sends[0]).toMatchObject({
        stage: 'implementation',
        reconciliation: 'state',
        threadId: 'owner',
      });
      await f.close();
      f = await completionFixture(1, fileStore(directory));
      f.state({ idle: true, run: 2 });
      const exhausted = await f.status();
      expect(exhausted).toMatchObject({
        reconciliation: { attempts: 1, limit: 1 },
        delivery: { active: false, activity: 'manual-recovery' },
      });
      expect(f.sends).toHaveLength(0);
      const control = await Effect.runPromise(fileStore(directory).readControl());
      expect(control.reconciliation?.pending?.index).toBe(1);
      if (exhausted.kind !== 'job' || exhausted.stageIndex === undefined)
        throw new Error('Missing retained job');
      await f.resume({
        jobId: exhausted.intent.id,
        index: exhausted.stageIndex,
        runId: 'run-2',
        revision: control.revision,
        resetReconciliation: true,
      });
      await f.status();
      expect(f.sends).toHaveLength(1);
      expect(
        (await Effect.runPromise(fileStore(directory).readControl())).reconciliation?.attempts
      ).toBe(1);
    } finally {
      await f.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it(
  'retains handback responsibility through restart without resending the instruction',
  serviceCompositionTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-handback-restart-'));
    let f = await completionFixture(3, fileStore(directory));
    try {
      f.state({ idle: true, dependencies: ['758'] });
      await f.status();
      await f.status();
      expect(f.sends).toHaveLength(1);
      await f.close();
      f = await completionFixture(3, fileStore(directory));
      f.state({ idle: true, run: 2, dependencies: ['758'], handbackVerified: true });
      expect(await f.status()).toMatchObject({
        delivery: { activity: 'dependency-handback', active: false },
      });
      expect(f.sends).toHaveLength(0);
      expect(await Effect.runPromise(fileStore(directory).read())).toMatchObject({ issue: 757 });
    } finally {
      await f.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it.each(['valid', 'cycle', 'invalid'] as const)(
  'invalidates completed handback when a concurrent %s dependency response supersedes verification',
  serviceCompositionTests,
  async (dependencyResult) => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-handback-supersede-'));
    const original = fileStore(directory);
    let interleave = false;
    let arm = false;
    let nested:
      | Awaited<ReturnType<Awaited<ReturnType<typeof completionFixture>>['status']>>
      | undefined;
    let owner: Awaited<ReturnType<typeof completionFixture>> | undefined;
    const store = {
      ...original,
      readControl: () =>
        Effect.gen(function* () {
          // A port read may capture a valid snapshot while another public operation
          // commits before that read returns. No private read-count assumption.
          const snapshot = yield* original.readControl();
          const currentOwner = owner;
          if (interleave && currentOwner) {
            interleave = false;
            currentOwner.state({
              idle: true,
              run: 3,
              dependencies: ['759'],
              dependencyResult,
              handbackVerified: true,
            });
            nested = yield* Effect.promise(() => currentOwner.status());
          }
          return snapshot;
        }),
    };
    const f = await completionFixture(dependencyResult === 'invalid' ? 0 : 3, store, () =>
      Effect.sync(() => {
        if (arm) {
          arm = false;
          interleave = true;
        }
      })
    );
    owner = f;
    try {
      f.state({ idle: true, dependencies: ['758'] });
      await f.status();
      await f.status();
      arm = true;
      f.state({ idle: true, handbackVerified: true });
      const outer = await f.status();
      expect(nested).toMatchObject({
        delivery: {
          activity: dependencyResult === 'valid' ? 'continuation-pending' : 'manual-recovery',
        },
      });
      expect(f.sends.map((request) => request.handback)).toEqual(
        dependencyResult === 'valid' ? [['758'], ['759']] : [['758']]
      );
      expect(outer).not.toMatchObject({ delivery: { activity: 'dependency-handback' } });
    } finally {
      await f.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

async function commitHandbackRelease(directory: string, completed: StartResult) {
  if (completed.kind !== 'job' || completed.delivery?.handbackRevision === undefined)
    throw new Error('Missing verified handback authority');
  const schedule = fileScheduleStore(directory);
  const admission = {
    issue: completed.intent.issue,
    base: completed.intent.base,
    context: completed.intent.context,
  };
  const initial = {
    revision: 0,
    concurrency: 1,
    allowance: 1,
    paused: false,
    admissions: [admission],
  };
  expect(await Effect.runPromise(schedule.save(initial))).toBe(true);
  expect(
    await Effect.runPromise(
      schedule.save(
        {
          ...initial,
          revision: 1,
          admissions: [],
          released: [{ admission, jobId: completed.intent.id }],
        },
        [
          {
            issue: completed.intent.issue,
            jobId: completed.intent.id,
            controlRevision: completed.delivery.handbackRevision,
          },
        ]
      )
    )
  ).toBe(true);
  return { intent: completed.intent, releaseRevision: completed.delivery.handbackRevision + 1 };
}

it.each([
  { stage: 'implementation', commit: 'a'.repeat(40) },
  { stage: 'review', commit: 'b'.repeat(40) },
])(
  'retires the old Job with its refund during $stage',
  serviceCompositionTests,
  async ({ stage, commit }) => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-handback-retired-'));
    let f = await completionFixture(3, fileStore(directory));
    try {
      if (stage === 'review') {
        f.state({ idle: true, accepted: true });
        expect(await f.status()).toMatchObject({ delivery: { stage: 'review', commit } });
      }
      f.state({ idle: true, dependencies: ['758'] });
      await f.status();
      await f.status();
      f.state({ idle: true, handbackVerified: true });
      const { intent, releaseRevision } = await commitHandbackRelease(directory, await f.status());
      const history = {
        kind: 'job',
        intent,
        controlRevision: releaseRevision,
        execution: { kind: 'absent' },
        delivery: { stage, commit, activity: 'dependency-handback', active: false, ready: false },
      };
      f.state({ idle: true, dependencies: ['759'] });
      expect(await f.status()).toMatchObject(history);
      expect(f.sends.map((request) => request.handback)).toEqual(
        stage === 'review' ? [undefined, ['758']] : [['758']]
      );
      await f.close();
      f = await completionFixture(3, fileStore(directory));
      expect(await f.status()).toMatchObject(history);
      expect(f.sends).toEqual([]);
      expect(await f.cancel(intent.id)).toEqual({ kind: 'rejected' });
      expect(await Effect.runPromise(f.store.read())).toEqual(intent);
    } finally {
      await f.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it(
  'rejects old handback evidence when association completion overlaps a newer instruction',
  serviceCompositionTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-handback-association-'));
    const original = fileStore(directory);
    let armed = false;
    let owner: Awaited<ReturnType<typeof completionFixture>> | undefined;
    let nested:
      | Awaited<ReturnType<Awaited<ReturnType<typeof completionFixture>>['status']>>
      | undefined;
    const store = {
      ...original,
      bindRun: (
        request: import('@wallpaperdb/factory-capabilities/job').StageRequest,
        runId: string,
        ordinal?: number
      ) =>
        Effect.gen(function* () {
          const bound = yield* original.bindRun(request, runId, ordinal);
          const currentOwner = owner;
          if (bound && armed && currentOwner) {
            armed = false;
            currentOwner.state({ idle: true, dependencies: ['759'], handbackVerified: true });
            nested = yield* Effect.promise(() => currentOwner.status());
          }
          return bound;
        }),
    };
    const f = await completionFixture(3, store);
    owner = f;
    try {
      f.state({ idle: true, dependencies: ['758'] });
      await f.status();
      await f.status();
      f.state({ idle: true, handbackVerified: true });
      armed = true;
      const outer = await f.status();
      expect(nested).toMatchObject({
        delivery: { activity: 'continuation-pending', active: true },
      });
      expect(f.sends.map((request) => request.handback)).toEqual([['758'], ['759']]);
      expect(outer).not.toMatchObject({ delivery: { activity: 'dependency-handback' } });
    } finally {
      await f.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it(
  'retains cycle recovery across restart until explicit reset revalidates the corrected response',
  serviceCompositionTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-dependency-cycle-'));
    let f = await completionFixture(3, fileStore(directory));
    try {
      f.state({ idle: true, dependencies: ['758'] });
      await f.status();
      await f.status();
      f.state({ idle: true, dependencies: ['759'], dependencyResult: 'cycle' });
      expect(await f.status()).toMatchObject({
        delivery: { activity: 'manual-recovery', active: false },
      });
      expect(await Effect.runPromise(f.store.claimStage(20))).toBe(false);
      await f.close();
      f = await completionFixture(3, fileStore(directory));
      f.state({
        idle: true,
        run: 2,
        dependencies: ['758'],
        dependencyResult: 'valid',
        handbackVerified: true,
      });
      const blocked = await f.status();
      expect(blocked).toMatchObject({ delivery: { activity: 'manual-recovery', active: false } });
      if (blocked.kind !== 'job' || blocked.stageIndex === undefined)
        throw new Error('Missing recovery association');
      const control = await Effect.runPromise(f.store.readControl());
      const handback = await f.resume({
        jobId: blocked.intent.id,
        index: blocked.stageIndex,
        runId: 'run-2',
        revision: control.revision,
        resetReconciliation: true,
      });
      expect(handback).toMatchObject({
        delivery: { activity: 'dependency-handback', active: false },
      });
      expect(
        (await Effect.runPromise(f.store.readControl())).reconciliation?.pending
      ).toBeUndefined();
      const { intent, releaseRevision } = await commitHandbackRelease(directory, handback);
      expect(await f.status()).toMatchObject({
        kind: 'job',
        intent,
        controlRevision: releaseRevision,
        execution: { kind: 'absent' },
        delivery: {
          stage: 'implementation',
          commit: 'a'.repeat(40),
          activity: 'dependency-handback',
          active: false,
          ready: false,
        },
      });
      expect(f.sends).toEqual([]);
    } finally {
      await f.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);
