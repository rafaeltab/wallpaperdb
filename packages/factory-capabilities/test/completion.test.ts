import { Deferred, Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { completionFixture as fixture } from './fixtures/completion.js';
import { controlledStore } from './fixtures/store.js';
import {
  type Control,
  type JobStore,
  type StageRequest,
  Unavailable,
} from '../src/capabilities/job/index.js';
import { requireFixture } from './fixtures/required.js';
import { capabilityTests } from './helpers/tags.js';

it(
  'claims and sends the retained winner after competing publication stage saves',
  capabilityTests,
  async () => {
    const store = controlledStore();
    const winner: StageRequest = {
      stage: 'publication',
      index: 2,
      threadId: 'owner',
      receiptProtocol: 'delivery-v1',
      commit: 'b'.repeat(40),
      previousRunId: 'run-2',
      ordinal: 3,
      publicationStartedAt: 90,
    };
    const sentBeforeClaim: number[] = [];
    const competingStore: JobStore = {
      ...store,
      saveStage: (request) =>
        request.stage === 'publication'
          ? store.saveStage(winner).pipe(Effect.andThen(() => store.saveStage(request)))
          : store.saveStage(request),
      claimStage: (index) =>
        Effect.gen(function* () {
          if (index === winner.index) sentBeforeClaim.push(f.sends.length);
          return yield* store.claimStage(index);
        }),
    };
    const f = await fixture(3, competingStore);
    try {
      f.state({ accepted: true, idle: true });
      await f.status();
      expect(f.sends).toMatchObject([{ stage: 'review' }]);

      f.state({ accepted: true, idle: true });
      expect(await f.status()).toMatchObject({
        publicationStartedAt: 90,
        delivery: { stage: 'publication', commit: 'b'.repeat(40), ready: false },
      });
      expect(await Effect.runPromise(store.readStage(2))).toEqual(winner);
      expect(sentBeforeClaim).toEqual([1]);
      expect((await Effect.runPromise(store.readControl())).claimed).toEqual([1, 2]);
      expect(f.sends).toHaveLength(2);
      expect(f.sends[1]).toEqual(winner);
    } finally {
      await f.close();
    }
  }
);

it.each([false, true])(
  'interrupts cancelled work when provisional reporting fails %s',
  capabilityTests,
  async (failed) => {
    let reportingFailed = false;
    const f = await fixture(3, controlledStore(), undefined, {
      begin: () => Effect.succeed(1),
      accepted: () => Effect.void,
      failed: () => Effect.void,
      observed: () =>
        reportingFailed
          ? Effect.fail(new Unavailable({ operation: 'report-observation', cause: 'buffer flush' }))
          : Effect.void,
    });
    try {
      const intent = await Effect.runPromise(f.store.read());
      if (!intent) throw new Error('Missing job');
      reportingFailed = failed;
      if (failed)
        await expect(f.cancel(intent.id)).rejects.toMatchObject({
          operation: 'report-observation',
        });
      else expect(await f.cancel(intent.id)).toMatchObject({ delivery: { activity: 'cancelled' } });
      expect(f.interrupts).toEqual(['owner']);
      expect(await Effect.runPromise(f.store.readControl())).toMatchObject({ cancelled: true });
    } finally {
      await f.close();
    }
  }
);

it.each([false, true])(
  'cancels during publication outage with retained PR %s',
  capabilityTests,
  async (retained) => {
    const f = await fixture();
    try {
      for (let stage = 0; stage < 2; stage++) {
        f.state({ accepted: true, idle: true });
        await f.status();
      }
      const control = await Effect.runPromise(f.store.readControl());
      expect(control.ownership).not.toHaveProperty('prUrl', expect.anything());
      if (retained)
        await Effect.runPromise(
          f.store.saveControl({
            ...control,
            revision: control.revision + 1,
            ownership: {
              threadId: 'owner',
              prUrl: 'https://github.com/rafaeltab/wallpaperdb/pull/999',
            },
          })
        );
      const intent = await Effect.runPromise(f.store.read());
      if (!intent) throw new Error('Missing job');
      f.state({ publicationUnavailable: true });
      expect(await f.cancel(intent.id)).toMatchObject({ delivery: { activity: 'cancelled' } });
      expect(f.interrupts).toEqual(['owner']);
      expect(await Effect.runPromise(f.store.readControl())).toMatchObject({ cancelled: true });
    } finally {
      await f.close();
    }
  }
);

it(
  'retains discovered publication ownership when receipt inspection fails',
  capabilityTests,
  async () => {
    const store = controlledStore();
    const failures: { operation: string; prUrl?: string }[] = [];
    const f = await fixture(3, store, undefined, {
      begin: () => Effect.succeed(1),
      accepted: () => Effect.void,
      failed: (_generation, _intent, operation) =>
        Effect.gen(function* () {
          const control = yield* store.readControl();
          failures.push({ operation, prUrl: control.ownership?.prUrl });
        }),
      observed: () => Effect.void,
    });
    try {
      for (let stage = 0; stage < 2; stage++) {
        f.state({ accepted: true, idle: true });
        await f.status();
      }
      f.state({ inspectFailed: true, idle: true });
      await expect(f.status()).rejects.toMatchObject({ operation: 'inspect-stage' });
      expect(await Effect.runPromise(f.store.readControl())).toMatchObject({
        ownership: {
          threadId: 'owner',
          prUrl: 'https://github.com/rafaeltab/wallpaperdb/pull/999',
        },
      });
      expect(failures).toContainEqual({
        operation: 'inspect-stage',
        prUrl: 'https://github.com/rafaeltab/wallpaperdb/pull/999',
      });
    } finally {
      await f.close();
    }
  }
);

it(
  'publishes observed terminal execution before receipt inspection fails',
  capabilityTests,
  async () => {
    const observations: import('../src/capabilities/job/index.js').Status[] = [];
    const f = await fixture(3, controlledStore(), undefined, {
      begin: () => Effect.succeed(1),
      accepted: () => Effect.void,
      failed: () => Effect.void,
      observed: (_generation, status) =>
        Effect.sync(() => {
          observations.push(status);
        }),
    });
    try {
      observations.length = 0;
      f.state({ idle: true, inspectFailed: true });
      await expect(f.status()).rejects.toBeDefined();
      expect(observations).toContainEqual(
        expect.objectContaining({ execution: expect.objectContaining({ status: 'completed' }) })
      );
      expect(observations.every((s) => s.kind !== 'job' || !s.delivery?.ready)).toBe(true);
    } finally {
      await f.close();
    }
  }
);

it(
  'retains the exact incomplete checks in the owning implementation reconciliation without advancing to review',
  capabilityTests,
  async () => {
    const f = await fixture();
    try {
      f.state({
        idle: true,
        rejection: { kind: 'checks-incomplete', checks: ['tests', 'coverage'] },
      });
      expect(await f.status()).toMatchObject({
        delivery: { progress: expect.stringContaining('tests, coverage') },
      });
      await f.status();
      expect(f.sends).toHaveLength(1);
      expect(f.sends[0]).toMatchObject({
        stage: 'implementation',
        reconciliationReason: { kind: 'checks-incomplete', checks: ['tests', 'coverage'] },
      });
      expect(
        (await Effect.runPromise(f.store.readControl())).reconciliation?.pending
      ).toMatchObject({
        reconciliationReason: { kind: 'checks-incomplete', checks: ['tests', 'coverage'] },
      });
      f.state({ accepted: true, idle: true, rejection: undefined });
      await f.status();
      expect(f.sends.at(-1)?.stage).toBe('review');
    } finally {
      await f.close();
    }
  }
);

it(
  'reconciles a failed idle state in the same job and spends a durable budget across stages',
  capabilityTests,
  async () => {
    const f = await fixture(2);
    try {
      expect(f.sends).toHaveLength(0);
      f.state({ idle: true });
      await f.status();
      await f.status();
      expect(f.sends).toHaveLength(1);
      expect(f.sends[0]).toMatchObject({
        threadId: 'owner',
        stage: 'implementation',
        reconciliation: 'state',
      });
      expect((await Effect.runPromise(f.store.readControl())).reconciliation?.attempts).toBe(1);
      f.state({ accepted: true, idle: true });
      await f.status();
      expect(f.sends.at(-1)?.stage).toBe('review');
      f.state({ idle: true });
      await f.status();
      await f.status();
      expect((await Effect.runPromise(f.store.readControl())).reconciliation?.attempts).toBe(2);
      f.state({ idle: true });
      expect(await f.status()).toMatchObject({
        delivery: {
          active: false,
          activity: 'manual-recovery',
          progress: expect.stringContaining('limit reached'),
        },
      });
    } finally {
      await f.close();
    }
  }
);
it(
  'migrates obsolete responses once without consuming reconciliation attempts',
  capabilityTests,
  async () => {
    const f = await fixture();
    try {
      f.state({ idle: true, migrationRequired: true });
      await f.status();
      await f.status();
      expect(f.sends).toHaveLength(1);
      expect(f.sends[0]?.reconciliation).toBe('migration');
      expect((await Effect.runPromise(f.store.readControl())).reconciliation).toMatchObject({
        attempts: 0,
        migrated: true,
      });
      f.state({ idle: true });
      expect(await f.status()).toMatchObject({
        delivery: {
          activity: 'manual-recovery',
          progress: expect.stringContaining('migration failed'),
        },
      });
      await f.status();
      expect(f.sends).toHaveLength(1);
    } finally {
      await f.close();
    }
  }
);
it.each([false, true])(
  'migrates retained legacy publication before evaluating current CI: failed=%s',
  capabilityTests,
  async (failed) => {
    const f = await fixture();
    try {
      for (let stage = 0; stage < 3; stage++) {
        f.state({ accepted: true, idle: true });
        await f.status();
      }
      f.state({ accepted: false, idle: true, migrationRequired: true, ready: !failed, failed });
      expect(await f.status()).toMatchObject({
        delivery: { stage: 'publication', ready: false, activity: 'continuation-pending' },
      });
      await f.status();
      await f.status();
      expect(f.sends).toHaveLength(3);
      expect(f.sends.at(-1)).toMatchObject({
        index: 4,
        threadId: 'owner',
        stage: 'publication',
        reconciliation: 'migration',
      });
      expect((await Effect.runPromise(f.store.readControl())).reconciliation).toMatchObject({
        migrated: true,
        attempts: 0,
      });
      f.state({ accepted: true, idle: true, migrationRequired: false });
      expect(await f.status()).toMatchObject({
        delivery: { stage: failed ? 'babysitting' : 'ci', ready: !failed },
      });
    } finally {
      await f.close();
    }
  }
);
it(
  'keeps retained CI migration unverified while busy and requires intervention after its single failed migration',
  capabilityTests,
  async () => {
    const f = await fixture();
    try {
      for (let stage = 0; stage < 3; stage++) {
        f.state({ accepted: true, idle: true });
        await f.status();
      }
      f.state({ accepted: false, idle: false, migrationRequired: true, ready: true });
      expect(await f.status()).toMatchObject({ delivery: { stage: 'ci', ready: false } });
      expect(f.sends).toHaveLength(2);
      f.state({ idle: true });
      await f.status();
      await f.status();
      f.state({ idle: true });
      expect(await f.status()).toMatchObject({
        delivery: {
          activity: 'manual-recovery',
          progress: expect.stringContaining('migration failed'),
        },
      });
      await f.status();
      expect(f.sends).toHaveLength(3);
      expect((await Effect.runPromise(f.store.readControl())).reconciliation?.attempts).toBe(0);
    } finally {
      await f.close();
    }
  }
);
it(
  'accepts a freshly checked and reviewed publication head while hosted CI remains independent',
  capabilityTests,
  async () => {
    const f = await fixture();
    try {
      f.state({ accepted: true, idle: true });
      await f.status();
      f.state({ accepted: true, idle: true });
      await f.status();
      f.state({ accepted: true, idle: true, commit: 'c'.repeat(40), prCommit: 'c'.repeat(40) });
      expect(await f.status()).toMatchObject({
        delivery: { stage: 'ci', commit: 'c'.repeat(40), ready: false },
      });
      f.state({ ready: true });
      expect(await f.status()).toMatchObject({ delivery: { ready: true } });
    } finally {
      await f.close();
    }
  }
);
it(
  'rejects a different PR head and asks the same agent to reconcile',
  capabilityTests,
  async () => {
    const f = await fixture();
    try {
      f.state({ accepted: true, idle: true });
      await f.status();
      f.state({ accepted: true, idle: true });
      await f.status();
      f.state({ accepted: true, idle: true, commit: 'c'.repeat(40) });
      expect(await f.status()).toMatchObject({
        delivery: { ready: false, activity: 'continuation-pending' },
      });
      f.state({ accepted: false });
      await f.status();
      expect(f.sends.at(-1)).toMatchObject({
        stage: 'publication',
        reconciliation: 'state',
        threadId: 'owner',
      });
    } finally {
      await f.close();
    }
  }
);
it(
  'requires explicit revision-checked reset after budget exhaustion and preserves cancellation',
  capabilityTests,
  async () => {
    const f = await fixture(1);
    try {
      f.state({ idle: true });
      await f.status();
      await f.status();
      f.state({ idle: true });
      const exhausted = await f.status();
      if (exhausted.kind !== 'job') throw new Error('Missing job');
      const control = await Effect.runPromise(f.store.readControl());
      const request = {
        jobId: exhausted.intent.id,
        index: requireFixture(exhausted.stageIndex, 'exhausted.stageIndex'),
        runId: 'run-2',
        revision: control.revision,
        resetReconciliation: true,
      };
      expect(await f.resume({ ...request, revision: control.revision - 1 })).toEqual({
        kind: 'rejected',
      });
      await f.resume(request);
      await f.status();
      expect(f.sends).toHaveLength(2);
      f.state({ idle: true });
      await f.status();
      await f.cancel(exhausted.intent.id);
      const cancelled = await Effect.runPromise(f.store.readControl());
      expect(
        await f.resume({
          ...request,
          index: requireFixture(f.sends.at(-1), 'f.sends.at(-1)').index,
          revision: cancelled.revision,
        })
      ).toEqual({ kind: 'rejected' });
      expect(f.sends).toHaveLength(2);
    } finally {
      await f.close();
    }
  }
);
it(
  'preserves the exhausted reconciliation budget when the provider run advances',
  capabilityTests,
  async () => {
    const f = await fixture(1);
    try {
      f.state({ idle: true });
      await f.status();
      await f.status();
      f.state({ idle: true });
      const exhausted = await f.status();
      if (exhausted.kind !== 'job') throw new Error('Missing job');
      const control = await Effect.runPromise(f.store.readControl());
      expect(control.reconciliation?.attempts).toBe(1);
      expect(exhausted.execution).toMatchObject({ run: { id: 'run-2' } });

      f.state({ run: 3 });
      expect(
        await f.resume({
          jobId: exhausted.intent.id,
          index: requireFixture(exhausted.stageIndex, 'exhausted.stageIndex'),
          runId: 'run-2',
          revision: control.revision,
          resetReconciliation: true,
        })
      ).toEqual({ kind: 'rejected' });
      expect((await Effect.runPromise(f.store.readControl())).reconciliation?.attempts).toBe(1);
      expect(f.sends).toHaveLength(1);
    } finally {
      await f.close();
    }
  }
);
it(
  'does not reconcile unverified or busy work even when checks failed',
  capabilityTests,
  async () => {
    const f = await fixture();
    try {
      await f.status();
      await f.status();
      expect(f.sends).toHaveLength(0);
      expect((await Effect.runPromise(f.store.readControl())).reconciliation).toBeUndefined();
    } finally {
      await f.close();
    }
  }
);
it(
  'retains a lost reconciliation send claim without counting transport recovery again',
  capabilityTests,
  async () => {
    const f = await fixture();
    try {
      f.state({ idle: true });
      await f.status();
      f.state({ lost: true });
      await expect(f.status()).rejects.toMatchObject({ operation: 'deliver-stage-uncertain' });
      await f.status();
      await f.status();
      expect(f.sends).toHaveLength(1);
      expect((await Effect.runPromise(f.store.readControl())).reconciliation?.attempts).toBe(1);
    } finally {
      await f.close();
    }
  }
);
it(
  'honors cancellation after authorizing reconciliation and before its send',
  capabilityTests,
  async () => {
    const f = await fixture();
    try {
      f.state({ idle: true });
      const status = await f.status();
      if (status.kind !== 'job') throw new Error('Missing job');
      await f.cancel(status.intent.id);
      await f.status();
      expect(f.sends).toHaveLength(0);
      expect(await f.status()).toMatchObject({ delivery: { activity: 'cancelled' } });
    } finally {
      await f.close();
    }
  }
);
it(
  'uses fresh completed stage evidence instead of reconciling an earlier running observation',
  capabilityTests,
  async () => {
    const f = await fixture();
    try {
      f.state({ idle: true, accepted: true, observationStatus: 'running' });
      expect(await f.status()).toMatchObject({ delivery: { stage: 'review' } });
      expect(f.sends).toHaveLength(1);
      expect(f.sends[0]?.reconciliation).toBeUndefined();
      expect((await Effect.runPromise(f.store.readControl())).reconciliation).toBeUndefined();
    } finally {
      await f.close();
    }
  }
);
it(
  'does not turn a dependency response into readiness through failed-babysitter recovery',
  capabilityTests,
  async () => {
    const f = await fixture();
    try {
      f.state({ accepted: true, idle: true });
      await f.status();
      f.state({ accepted: true, idle: true });
      await f.status();
      f.state({ accepted: true, idle: true });
      await f.status();
      await Effect.runPromise(
        f.store.saveStage({
          index: 4,
          stage: 'babysitting',
          threadId: 'owner',
          commit: 'b'.repeat(40),
          previousRunId: 'run-3',
          ordinal: 4,
        })
      );
      await Effect.runPromise(f.store.claimStage(4));
      f.state({
        accepted: false,
        idle: true,
        observationStatus: 'failed',
        run: 4,
        dependencies: ['758'],
        ready: true,
      });
      expect(await f.status()).toMatchObject({ delivery: { ready: false } });
    } finally {
      await f.close();
    }
  }
);

it.each([
  { status: 'failed', attempts: 0 },
  { status: 'interrupted', attempts: 0 },
  { status: 'failed', attempts: 2 },
  { status: 'interrupted', attempts: 2 },
])(
  'observes successful CI before idle $status reconciliation with $attempts attempts spent',
  capabilityTests,
  async ({ status, attempts }) => {
    const f = await fixture(2);
    try {
      for (let stage = 0; stage < 3; stage++) {
        f.state({ accepted: true, idle: true });
        await f.status();
      }
      await Effect.runPromise(
        f.store.saveStage({
          index: 4,
          stage: 'babysitting',
          threadId: 'owner',
          commit: 'b'.repeat(40),
          previousRunId: 'run-3',
          ordinal: 4,
        })
      );
      await Effect.runPromise(f.store.claimStage(4));
      const control = await Effect.runPromise(f.store.readControl());
      await Effect.runPromise(
        f.store.saveControl({
          ...control,
          revision: control.revision + 1,
          reconciliation: { attempts, migrated: false },
        })
      );
      f.state({ accepted: false, idle: true, observationStatus: status, run: 4, ready: true });
      const sends = f.sends.length;
      for (let observation = 0; observation < 2; observation++)
        expect(await f.status()).toMatchObject({
          resume: undefined,
          delivery: { stage: 'ci', ready: true, active: false },
        });
      expect(f.sends).toHaveLength(sends);
      expect((await Effect.runPromise(f.store.readControl())).reconciliation).toEqual({
        attempts,
        migrated: false,
      });
      expect(await Effect.runPromise(f.store.readStage(5))).toBeNull();
    } finally {
      await f.close();
    }
  }
);

it(
  'charges one reconciliation when overlapping observations authorize the same instruction',
  capabilityTests,
  async () => {
    const store = controlledStore();
    const associated = await Effect.runPromise(Deferred.make<void>());
    const authorized = await Effect.runPromise(Deferred.make<void>());
    let bindings = 0;
    let overlapping = false;
    const f = await fixture(2, {
      ...store,
      bindRun: (request, runId, ordinal) =>
        Effect.gen(function* () {
          const bound = yield* store.bindRun(request, runId, ordinal);
          if (!overlapping || request.index !== 0) return bound;
          bindings++;
          if (bindings === 1) yield* Deferred.await(associated);
          else {
            yield* Deferred.succeed(associated, undefined);
            yield* Deferred.await(authorized);
          }
          return bound;
        }),
      saveControl: (control, stage) =>
        store
          .saveControl(control, stage)
          .pipe(
            Effect.tap((saved) =>
              saved && control.reconciliation?.pending
                ? Deferred.succeed(authorized, undefined)
                : Effect.void
            )
          ),
    });
    try {
      overlapping = true;
      f.state({ idle: true });
      await Promise.all([f.status(), f.status()]);
      expect((await Effect.runPromise(store.readControl())).reconciliation?.attempts).toBe(1);
      await f.status();
      expect(f.sends).toHaveLength(1);
      f.state({ idle: true });
      expect(await f.status()).toMatchObject({ delivery: { activity: 'continuation-pending' } });
      expect((await Effect.runPromise(store.readControl())).reconciliation?.attempts).toBe(2);
      await f.status();
      expect(f.sends).toHaveLength(2);
    } finally {
      await f.close();
    }
  }
);
it.each([undefined, true])(
  'requires intervention after a migration without a supported response: %s',
  capabilityTests,
  async (migrationRequired) => {
    const f = await fixture();
    try {
      f.state({ idle: true, migrationRequired: true });
      await f.status();
      await f.status();
      f.state({ idle: true, migrationRequired });
      expect(await f.status()).toMatchObject({
        delivery: {
          activity: 'manual-recovery',
          active: false,
          progress: expect.stringContaining('migration failed'),
        },
      });
      await f.status();
      expect(f.sends).toHaveLength(1);
      expect((await Effect.runPromise(f.store.readControl())).reconciliation?.attempts).toBe(0);
    } finally {
      await f.close();
    }
  }
);
it(
  'reconciles a supported negative state after migration using the ordinary budget',
  capabilityTests,
  async () => {
    const f = await fixture();
    try {
      f.state({ idle: true, migrationRequired: true });
      await f.status();
      await f.status();
      f.state({ idle: true, migrationRequired: false });
      expect(await f.status()).toMatchObject({ delivery: { activity: 'continuation-pending' } });
      await f.status();
      expect(f.sends.map((request) => request.reconciliation)).toEqual(['migration', 'state']);
      expect((await Effect.runPromise(f.store.readControl())).reconciliation?.attempts).toBe(1);
    } finally {
      await f.close();
    }
  }
);

it(
  'keeps the reconciliation slot when an overlapping authorization loses the control revision',
  capabilityTests,
  async () => {
    const store = controlledStore();
    const gate = await Effect.runPromise(Deferred.make<void>());
    let armed = false;
    let arrivals = 0;
    const f = await fixture(2, {
      ...store,
      saveControl: (control, stage) =>
        Effect.gen(function* () {
          if (armed && control.reconciliation?.pending?.index === 1) {
            arrivals++;
            if (arrivals === 2) yield* Deferred.succeed(gate, undefined);
            yield* Deferred.await(gate);
          }
          return yield* store.saveControl(control, stage);
        }),
    });
    try {
      armed = true;
      f.state({ idle: true });
      const observations = await Promise.all([f.status(), f.status()]);
      for (const status of observations)
        expect(status).toMatchObject({
          delivery: { activity: 'continuation-pending', active: true },
        });
      expect((await Effect.runPromise(store.readControl())).reconciliation?.attempts).toBe(1);
      await f.status();
      expect(f.sends).toHaveLength(1);
    } finally {
      await f.close();
    }
  }
);
it(
  'reconciles a PR mismatch after migration with accepted local evidence and absent pending-format metadata',
  capabilityTests,
  async () => {
    const f = await fixture();
    try {
      f.state({ idle: true, accepted: true });
      await f.status();
      f.state({ idle: true, accepted: true });
      await f.status();
      f.state({ idle: true, accepted: false, migrationRequired: true });
      await f.status();
      await f.status();
      f.state({
        idle: true,
        accepted: true,
        migrationRequired: undefined,
        prCommit: 'c'.repeat(40),
      });
      expect(await f.status()).toMatchObject({
        delivery: { activity: 'continuation-pending', active: true },
      });
      expect((await Effect.runPromise(f.store.readControl())).reconciliation?.attempts).toBe(1);
      await f.status();
      expect(f.sends.at(-1)).toMatchObject({ stage: 'publication', reconciliation: 'state' });
    } finally {
      await f.close();
    }
  }
);

it(
  'does not spend a stale implementation attempt after a concurrent valid observation advances the stage',
  capabilityTests,
  async () => {
    const store = controlledStore();
    const entered = await Effect.runPromise(Deferred.make<void>());
    const release = await Effect.runPromise(Deferred.make<void>());
    let armed = false;
    let gated = false;
    const f = await fixture(1, {
      ...store,
      saveControl: (control, stage) =>
        Effect.gen(function* () {
          if (armed && !gated && control.reconciliation?.pending?.index === 1) {
            gated = true;
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(release);
          }
          return yield* store.saveControl(control, stage);
        }),
    });
    try {
      armed = true;
      f.state({ idle: true });
      const stale = f.status();
      await Effect.runPromise(Deferred.await(entered));
      f.state({ idle: true, accepted: true });
      await f.status();
      expect(f.sends).toHaveLength(1);
      expect(f.sends[0]?.stage).toBe('review');
      await Effect.runPromise(Deferred.succeed(release, undefined));
      expect(await stale).toMatchObject({
        delivery: { activity: 'continuation-pending', active: true },
      });
      expect((await Effect.runPromise(store.readControl())).reconciliation).toBeUndefined();
      expect(await Effect.runPromise(store.readStage(1))).toMatchObject({ stage: 'review' });
      f.state({ idle: true, accepted: false });
      expect(await f.status()).toMatchObject({
        reconciliation: { attempts: 1 },
        delivery: { activity: 'continuation-pending' },
      });
      await f.status();
      expect(f.sends).toHaveLength(2);
      expect(f.sends[1]).toMatchObject({ stage: 'review', reconciliation: 'state' });
    } finally {
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await f.close();
    }
  }
);

it(
  'carries the verified new comparison into review and publication without changing admission identity',
  capabilityTests,
  async () => {
    const f = await fixture();
    try {
      const base = 'd'.repeat(40);
      f.state({ accepted: true, idle: true, base });
      await f.status();
      expect(f.sends.at(-1)).toMatchObject({ stage: 'review', acceptedBase: base });
      f.state({ accepted: true, idle: true });
      await f.status();
      expect(f.sends.at(-1)).toMatchObject({ stage: 'publication', acceptedBase: base });
      expect(await Effect.runPromise(f.store.read())).toMatchObject({ base: 'a'.repeat(40) });
    } finally {
      await f.close();
    }
  }
);
it(
  'withholds progression and reconciliation for an unexpected comparison',
  capabilityTests,
  async () => {
    const f = await fixture();
    try {
      f.state({ idle: true, unexpectedBase: true });
      expect(await f.status()).toMatchObject({
        delivery: { activity: 'manual-recovery', active: false, ready: false },
      });
      expect(f.sends).toHaveLength(0);
    } finally {
      await f.close();
    }
  }
);

it.each(['unverified', 'manual-recovery', 'manual-continuation'] as const)(
  'releases landed work despite %s without requiring another receipt',
  capabilityTests,
  async (state) => {
    const f = await fixture(state === 'manual-recovery' ? 0 : 3);
    try {
      f.state({ observationStatus: 'completed', idle: state === 'manual-recovery' });
      if (state === 'manual-recovery')
        expect(await f.status()).toMatchObject({ delivery: { activity: 'manual-recovery' } });
      f.state({ landed: true, manual: state === 'manual-continuation', inspectFailed: true });
      expect(await f.status()).toMatchObject({
        delivery: { landed: true, active: false, pr: { kind: 'found', landed: true } },
      });
      expect(f.sends).toEqual([]);
      expect(f.releases).toEqual([757]);
    } finally {
      await f.close();
    }
  }
);

it(
  'releases an explicit job with verified landing and no accepted publication receipt',
  capabilityTests,
  async () => {
    const store = controlledStore();
    await Effect.runPromise(
      store.reserve({
        id: 'externally-landed',
        actionId: 'original-implementation',
        issue: 757,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/757',
        branch: 'factory/externally-landed',
        base: 'a'.repeat(40),
        context: 'issue only',
        createdAt: 0,
        expectedStage: 'implementation',
      })
    );
    const f = await fixture(3, store);
    try {
      f.state({
        observationStatus: 'completed',
        landed: true,
        inspectFailed: true,
        publicationUnavailable: true,
      });
      const status = await f.status();
      expect(status).toMatchObject({ delivery: { landed: true, active: false } });
      if (status.kind !== 'job') throw new Error('Expected the owning job');
      expect(status.publication).toBeUndefined();
      expect(f.releases).toEqual([757]);
      expect(f.sends).toEqual([]);
    } finally {
      await f.close();
    }
  }
);

it.each([
  'matching',
  'adopted-answer',
  'adopted-during-inspection',
  'unsent-reconciliation',
  'successor-claimed-during-inspection',
  'comparison-absent-after-landing',
  'different-target',
  'different-head',
  'missing',
  'unclaimed',
  'inspect-stage',
  'save-control',
  'unverified-checkout',
  'run-changed',
] as const)(
  'reconciles an explicit job that lands before its receipt is observed, %s',
  capabilityTests,
  async (receipt) => {
    const persisted = controlledStore();
    let receiptWriteUnavailable = receipt === 'save-control';
    const store: JobStore = {
      ...persisted,
      claimStage: (index) =>
        receipt === 'unclaimed' && index === 2
          ? Effect.succeed(false)
          : persisted.claimStage(index),
      saveControl: (control, stage) => {
        if (receiptWriteUnavailable && control.publication) {
          receiptWriteUnavailable = false;
          return Effect.fail(
            new Unavailable({ operation: 'save-control', cause: 'controlled outage' })
          );
        }
        return persisted.saveControl(control, stage);
      },
    };
    const actionId = 'published-implementation';
    await Effect.runPromise(
      store.reserve({
        id: 'merged-publication',
        actionId,
        issue: 757,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/757',
        branch: 'factory/merged-publication',
        base: 'a'.repeat(40),
        context: 'issue only',
        createdAt: 0,
        expectedStage: 'implementation',
      })
    );
    const f = await fixture(3, store);
    try {
      for (let stage = 0; stage < 2; stage++) {
        f.state({ accepted: true, idle: true });
        await f.status();
      }
      if (receipt === 'adopted-answer' || receipt === 'adopted-during-inspection') {
        const publication = f.sends.find(({ stage }) => stage === 'publication');
        if (!publication) throw new Error('Expected the original publication delivery');
        const adoption = store.saveStage({
          ...publication,
          index: publication.index + 1,
          previousRunId: 'run-3',
          ordinal: 4,
          observedRunId: 'run-4',
          deliveryIndex: publication.index,
          resume: false,
        });
        if (receipt === 'adopted-answer') await Effect.runPromise(adoption);
        else f.state({ afterInspection: adoption });
        f.state({ run: 4 });
      }
      if (
        receipt === 'unsent-reconciliation' ||
        receipt === 'successor-claimed-during-inspection'
      ) {
        f.state({ accepted: true, idle: true, publicationAbsent: true });
        expect(await f.status()).toMatchObject({
          delivery: { activity: 'continuation-pending' },
        });
        const successor = await Effect.runPromise(store.readStage(3));
        if (!successor) throw new Error('Expected the reserved reconciliation');
        expect(successor).toMatchObject({ stage: 'publication', reconciliation: 'state' });
        f.state({ publicationAbsent: false });
        if (receipt === 'successor-claimed-during-inspection')
          f.state({ afterInspection: store.claimStage(successor.index) });
      }
      const commit = 'b'.repeat(40);
      f.state({
        accepted: receipt !== 'missing' && receipt !== 'run-changed',
        idle: true,
        landed: true,
        inspectFailed:
          receipt === 'inspect-stage' ||
          receipt === 'unverified-checkout' ||
          receipt === 'unclaimed',
        checkoutUnverified: receipt === 'unverified-checkout',
        comparisonAbsent:
          receipt === 'comparison-absent-after-landing' || receipt === 'different-target',
        comparisonTargetMatched: receipt !== 'different-target',
        runAfterInspection: receipt === 'run-changed' ? 4 : undefined,
        prCommit: receipt === 'different-head' ? 'c'.repeat(40) : commit,
      });
      if (
        receipt === 'inspect-stage' ||
        receipt === 'save-control' ||
        receipt === 'unverified-checkout'
      ) {
        await expect(f.status()).rejects.toMatchObject({
          operation: receipt === 'save-control' ? 'save-control' : 'inspect-stage',
        });
        expect(f.releases).toEqual([]);
        expect((await Effect.runPromise(store.readControl())).retirement).toBeUndefined();
        f.state({ inspectFailed: false, checkoutUnverified: false });
      }
      if (receipt === 'run-changed' || receipt === 'adopted-during-inspection') {
        expect(await f.status()).toMatchObject({ delivery: { landed: false } });
        expect(f.releases).toEqual([]);
        expect((await Effect.runPromise(store.readControl())).retirement).toBeUndefined();
        f.state({ accepted: true });
      }
      if (receipt === 'successor-claimed-during-inspection') {
        expect(await f.status()).toMatchObject({ delivery: { landed: false, active: true } });
        expect(f.releases).toEqual([]);
        expect((await Effect.runPromise(store.readControl())).publication).toBeUndefined();
        f.state({ run: 4 });
      }
      const retired = await f.status();
      expect(retired).toMatchObject({ delivery: { landed: true, active: false } });
      expect(f.releases).toEqual([757]);
      expect(f.sends.map(({ stage }) => stage)).toEqual(
        receipt === 'unclaimed' ? ['review'] : ['review', 'publication']
      );
      expect((await Effect.runPromise(store.readControl())).publication).toEqual(
        receipt !== 'different-head' &&
          receipt !== 'different-target' &&
          receipt !== 'missing' &&
          receipt !== 'unclaimed'
          ? { pr: 999, url: 'https://github.com/rafaeltab/wallpaperdb/pull/999', commit }
          : undefined
      );
    } finally {
      await f.close();
    }
  }
);

it.each([
  { reason: 'managed work is active', managedIdle: false },
  { reason: 'managed idleness is unavailable', managedIdle: 'unavailable' },
] as const)(
  'retains landed work while $reason and releases once idleness is verified',
  capabilityTests,
  async ({ managedIdle }) => {
    const f = await fixture();
    try {
      f.state({
        observationStatus: 'completed',
        landed: true,
        managedIdle,
        inspectFailed: true,
      });
      expect(await f.status()).toMatchObject({
        delivery: {
          landed: false,
          active: true,
          progress: 'Landing verified; managed work is active or unverified.',
        },
      });
      expect(f.releases).toEqual([]);
      expect(f.sends).toEqual([]);
      f.state({ managedIdle: true });
      expect(await f.status()).toMatchObject({ delivery: { landed: true, active: false } });
      expect(f.releases).toEqual([757]);
      expect(f.sends).toEqual([]);
    } finally {
      await f.close();
    }
  }
);

it(
  'keeps verified retirement after releasing the managed observation subscription',
  capabilityTests,
  async () => {
    const f = await fixture();
    try {
      f.state({ observationStatus: 'completed', landed: true, inspectFailed: true });
      expect(await f.status()).toMatchObject({ delivery: { landed: true, active: false } });
      expect(f.releases).toEqual([757]);
      // Production release removes this owner's managed lineage. Subsequent
      // inactivity queries cannot prove idle after that intentional removal.
      f.state({ managedIdle: false });
      expect(await f.status()).toMatchObject({ delivery: { landed: true, active: false } });
      expect(f.sends).toEqual([]);
    } finally {
      await f.close();
    }
  }
);

it(
  'retains canonical job identity and the retry branch across retired status polls',
  capabilityTests,
  async () => {
    const f = await fixture(0);
    try {
      f.state({ idle: true, observationStatus: 'completed', publicationAbsent: true });
      const stopped = await f.status();
      if (stopped.kind !== 'job' || !stopped.retry) throw new Error('Missing fresh retry');
      const original = stopped.intent;
      const retried = await f.retry({ jobId: original.id, ...stopped.retry });
      expect(retried).toMatchObject({
        kind: 'job',
        intent: { branch: `${original.branch}-retry-1` },
      });
      f.state({ landed: true, observationStatus: 'completed', publicationAbsent: false });
      const first = await f.status();
      const next = await f.status();
      const expected = { id: original.id, branch: `${original.branch}-retry-1` };
      expect(first).toMatchObject({ intent: expected, delivery: { landed: true, active: false } });
      expect(next).toMatchObject({ intent: expected, delivery: { landed: true, active: false } });
    } finally {
      await f.close();
    }
  }
);

describe('control committed concurrently with an observation', capabilityTests, () => {
  const concurrently = (store: JobStore, change: (control: Control) => Partial<Control>) =>
    Effect.flatMap(store.readControl(), (control) =>
      store.saveControl({ ...control, ...change(control), revision: control.revision + 1 })
    );

  it('observes the new attempt when a restart commits during observation', async () => {
    const f = await fixture();
    try {
      const original = await f.status();
      if (original.kind !== 'job') throw new Error('Missing job');
      f.state({
        idle: true,
        afterInspection: concurrently(f.store, () => ({ restart: { index: 1 } })),
      });
      expect(await f.status()).toMatchObject({
        intent: { branch: `${original.intent.branch}-retry-1` },
      });
    } finally {
      await f.close();
    }
  });

  it('reports the released attempt when a handback commits during observation', async () => {
    const f = await fixture();
    try {
      f.state({ idle: true, afterInspection: concurrently(f.store, () => ({ released: true })) });
      expect(await f.status()).toMatchObject({
        execution: { kind: 'absent' },
        delivery: {
          activity: 'dependency-handback',
          active: false,
          progress: 'Attempt released; retained for history only.',
        },
      });
      expect(f.releases).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it('reports the retry attempt retired by another observer without releasing again', async () => {
    const f = await fixture();
    try {
      const original = await f.status();
      if (original.kind !== 'job') throw new Error('Missing job');
      await Effect.runPromise(concurrently(f.store, () => ({ restart: { index: 1 } })));
      f.state({
        idle: true,
        afterInspection: concurrently(f.store, () => ({
          retirement: {
            publication: {
              url: 'https://github.com/rafaeltab/wallpaperdb/pull/999',
              commit: 'b'.repeat(40),
              base: 'a'.repeat(40),
            },
            execution: { threadId: 'owner', status: 'completed' },
          },
        })),
      });
      expect(await f.status()).toMatchObject({
        intent: { id: original.intent.id, branch: `${original.intent.branch}-retry-1` },
        delivery: { landed: true, active: false },
      });
      expect(f.releases).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it('observes again when its landing retirement loses to a concurrent writer', async () => {
    const store = controlledStore();
    let lost = false;
    const f = await fixture(3, {
      ...store,
      saveControl: (control, stage) =>
        control.retirement && !lost
          ? store.saveControl(control, stage).pipe(
              Effect.map(() => {
                // The retirement commits, but as another writer's: this save reports a loss.
                lost = true;
                return false;
              })
            )
          : store.saveControl(control, stage),
    });
    try {
      f.state({ observationStatus: 'completed', landed: true, inspectFailed: true });
      expect(await f.status()).toMatchObject({ delivery: { landed: true, active: false } });
      expect(lost).toBe(true);
      expect(f.releases).toEqual([757]);
    } finally {
      await f.close();
    }
  });
});

const limitReset = Date.parse('2026-12-08T03:00:00.000Z');

it(
  'holds a provider-limited run without reconciling, then accepts the receipt after T3 resumes (#930)',
  capabilityTests,
  async () => {
    const f = await fixture();
    try {
      f.state({ providerLimited: { resetAt: limitReset }, observationStatus: 'failed' });
      for (let poll = 0; poll < 4; poll++)
        expect(await f.status()).toMatchObject({
          delivery: {
            stage: 'implementation',
            activity: 'provider-limited',
            active: true,
            progress: expect.stringContaining('2026-12-08T03:00:00.000Z'),
          },
        });
      expect(f.sends).toHaveLength(0);
      expect((await Effect.runPromise(f.store.readControl())).reconciliation).toBeUndefined();

      f.state({
        run: 2,
        providerLimited: undefined,
        idle: true,
        accepted: true,
        observationStatus: 'completed',
      });
      await f.status();
      expect(f.sends).toHaveLength(1);
      expect(f.sends[0]).toMatchObject({ stage: 'review', previousRunId: 'run-2' });
      expect(f.sends[0]?.reconciliation).toBeUndefined();
      expect((await Effect.runPromise(f.store.readControl())).reconciliation).toBeUndefined();
    } finally {
      await f.close();
    }
  }
);

it('omits an unreadable provider reset time from the held activity', capabilityTests, async () => {
  const f = await fixture();
  try {
    f.state({ providerLimited: {}, observationStatus: 'failed' });
    const status = await f.status();
    expect(status).toMatchObject({ delivery: { activity: 'provider-limited' } });
    if (status.kind !== 'job') throw new Error('Missing job');
    expect(status.delivery?.progress).toBe(
      'Provider usage limit reached. Held until T3 or a maintainer resumes the owning thread.'
    );
    expect(f.sends).toHaveLength(0);
  } finally {
    await f.close();
  }
});

it(
  'reconciles a newer failed run without a receipt once the limited run is superseded',
  capabilityTests,
  async () => {
    const f = await fixture();
    try {
      f.state({ providerLimited: { resetAt: limitReset }, observationStatus: 'failed' });
      await f.status();
      f.state({ run: 2, providerLimited: undefined, idle: true });
      await f.status();
      await f.status();
      expect(f.sends).toHaveLength(1);
      expect(f.sends[0]).toMatchObject({
        stage: 'implementation',
        reconciliation: 'state',
        previousRunId: 'run-2',
      });
      expect((await Effect.runPromise(f.store.readControl())).reconciliation?.attempts).toBe(1);
    } finally {
      await f.close();
    }
  }
);

it(
  'shows a provider-limited dependency handback as held without sending it again',
  capabilityTests,
  async () => {
    const f = await fixture();
    try {
      f.state({ idle: true, run: 2, dependencies: ['758'], handbackVerified: true });
      await f.status();
      await f.status();
      expect(f.sends.filter((request) => request.handback)).toHaveLength(1);
      const sends = f.sends.length;
      f.state({ providerLimited: { resetAt: limitReset }, observationStatus: 'failed' });
      for (let poll = 0; poll < 3; poll++)
        expect(await f.status()).toMatchObject({
          delivery: {
            activity: 'provider-limited',
            active: true,
            progress: expect.stringContaining('2026-12-08T03:00:00.000Z'),
          },
        });
      expect(f.sends).toHaveLength(sends);
    } finally {
      await f.close();
    }
  }
);

it(
  'never lets a dependency handback inherit the maintainer marker of a retried provider-limited stage',
  capabilityTests,
  async () => {
    const f = await fixture();
    try {
      f.state({ providerLimited: { resetAt: limitReset }, observationStatus: 'failed' });
      const limited = await f.status();
      if (limited.kind !== 'job' || !limited.resume || !('runId' in limited.resume))
        throw new Error('Expected a maintainer Resume for the provider-limited run');
      await f.resume({ jobId: limited.intent.id, ...limited.resume });
      await f.status();
      expect(f.sends[0]).toMatchObject({ maintainerResume: true });
      f.state({
        providerLimited: undefined,
        idle: true,
        observationStatus: 'completed',
        run: 2,
        dependencies: ['758'],
        handbackVerified: true,
      });
      await f.status();
      await f.status();
      const handback = f.sends.find((request) => request.handback);
      expect(handback).toBeDefined();
      expect(handback?.maintainerResume).toBeUndefined();
    } finally {
      await f.close();
    }
  }
);

it(
  'never lets a reconciliation inherit the maintainer marker of a retried provider-limited stage',
  capabilityTests,
  async () => {
    const f = await fixture();
    try {
      f.state({ providerLimited: { resetAt: limitReset }, observationStatus: 'failed' });
      const limited = await f.status();
      if (limited.kind !== 'job' || !limited.resume || !('runId' in limited.resume))
        throw new Error('Expected a maintainer Resume for the provider-limited run');
      await f.resume({ jobId: limited.intent.id, ...limited.resume });
      await f.status();
      expect(f.sends).toHaveLength(1);
      expect(f.sends[0]).toMatchObject({ resume: true, maintainerResume: true });
      f.state({ providerLimited: undefined, idle: true, observationStatus: 'failed' });
      await f.status();
      await f.status();
      expect(f.sends).toHaveLength(2);
      expect(f.sends[1]).toMatchObject({ reconciliation: 'state' });
      expect(f.sends[1]?.maintainerResume).toBeUndefined();
    } finally {
      await f.close();
    }
  }
);
