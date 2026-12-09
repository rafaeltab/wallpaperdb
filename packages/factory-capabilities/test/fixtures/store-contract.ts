import { Effect } from 'effect';
import { expect, it } from 'vitest';
import type { Intent, JobStore } from '../../src/capabilities/job/index.js';
export function storeContract(
  name: string,
  setup: () => Promise<{ store: JobStore; reopen: () => JobStore; close: () => Promise<void> }>
) {
  it.each(['claimed', 'rejected'] as const)(
    `${name}: retains an exclusive launch disposition after reopen: %s`,
    async (disposition) => {
      const fixture = await setup();
      try {
        expect(await Effect.runPromise(fixture.store.launchClaim())).toBe('unclaimed');
        expect(
          await Effect.runPromise(
            fixture.store.claimLaunch(disposition === 'rejected' ? 'rejected' : undefined)
          )
        ).toBe(true);
        const reopened = fixture.reopen();
        expect(await Effect.runPromise(reopened.launchClaim())).toBe(disposition);
        expect(await Effect.runPromise(reopened.claimLaunch())).toBe(false);
        expect(await Effect.runPromise(reopened.claimLaunch('rejected'))).toBe(false);
      } finally {
        await fixture.close();
      }
    }
  );

  it(`${name}: retains the implementation publication independently of CI prerequisites`, async () => {
    const fixture = await setup();
    try {
      const publication = {
        pr: 102,
        url: 'https://github.com/rafaeltab/wallpaperdb/pull/102',
        commit: 'a'.repeat(40),
      };
      const control = await Effect.runPromise(fixture.store.readControl());
      expect(
        await Effect.runPromise(
          fixture.store.saveControl({
            ...control,
            revision: control.revision + 1,
            publication,
          })
        )
      ).toBe(true);
      const reopened = await Effect.runPromise(fixture.reopen().readControl());
      expect(reopened.publication).toEqual(publication);
      expect(reopened.prerequisite).toBeUndefined();
    } finally {
      await fixture.close();
    }
  });

  it(`${name}: preserves optional CI lifecycle timestamps across reopening`, async () => {
    const fixture = await setup();
    try {
      const stage = {
        index: 0,
        stage: 'ci' as const,
        threadId: 'owner',
        commit: 'a'.repeat(40),
        previousRunId: 'run',
        ciStartedAt: 1234,
        ciRepair: true,
      };
      await Effect.runPromise(fixture.store.saveStage(stage));
      expect(await Effect.runPromise(fixture.reopen().readStage(0))).toEqual(stage);
      const wait = {
        revision: 0,
        progress: 'checks',
        deadline: 3600500,
        nudged: false,
        startedAt: 500,
      };
      await Effect.runPromise(fixture.store.saveWait(wait));
      expect(await Effect.runPromise(fixture.reopen().readWait())).toEqual(wait);
      await Effect.runPromise(fixture.store.saveWait({ ...wait, revision: 1, startedAt: null }));
      expect(await Effect.runPromise(fixture.reopen().readWait())).toMatchObject({
        startedAt: null,
      });
    } finally {
      await fixture.close();
    }
  });
  it.each(['reserve', 'occupied', 'stale', 'mismatch', 'race-reserve', 'race-stage'] as const)(
    `${name}: atomically reserves a reconciliation stage with its budget: %s`,
    async (kind) => {
      const fixture = await setup();
      try {
        const request = {
          index: 1,
          stage: 'implementation' as const,
          threadId: 'owner',
          commit: 'a'.repeat(40),
          previousRunId: 'run-1',
          ordinal: 2,
          reconciliation: 'state' as const,
        };
        const review = { ...request, stage: 'review' as const, reconciliation: undefined };
        const current = await Effect.runPromise(fixture.store.readControl());
        const control = {
          ...current,
          revision: current.revision + 1,
          reconciliation: { attempts: 1, migrated: false, pending: request },
        };
        if (kind === 'occupied') await Effect.runPromise(fixture.store.saveStage(review));
        if (kind === 'stale')
          await Effect.runPromise(
            fixture.store.saveControl({
              ...current,
              revision: current.revision + 1,
              cancelled: true,
            })
          );
        if (kind.startsWith('race')) {
          const reserve = () => Effect.runPromise(fixture.store.saveControl(control, request));
          const advance = () => Effect.runPromise(fixture.reopen().saveStage(review));
          await Promise.all(
            kind === 'race-reserve' ? [reserve(), advance()] : [advance(), reserve()]
          );
          const state = await Effect.runPromise(fixture.reopen().readControl());
          const stage = await Effect.runPromise(fixture.reopen().readStage(1));
          if (state.reconciliation) expect(stage).toEqual(request);
          else expect(stage).toEqual(review);
        } else {
          const won = await Effect.runPromise(
            fixture.store.saveControl(control, kind === 'mismatch' ? review : request)
          );
          expect(won).toBe(kind === 'reserve');
          expect(await Effect.runPromise(fixture.reopen().readStage(1))).toEqual(
            kind === 'reserve' ? request : kind === 'occupied' ? review : null
          );
          expect((await Effect.runPromise(fixture.reopen().readControl())).reconciliation).toEqual(
            kind === 'reserve' ? control.reconciliation : undefined
          );
        }
      } finally {
        await fixture.close();
      }
    }
  );
  it(`${name}: retains reconciliation budget, migration and exact instruction across reopen and send claims`, async () => {
    const fixture = await setup();
    try {
      const current = await Effect.runPromise(fixture.store.readControl());
      const pending = {
        index: 7,
        stage: 'publication' as const,
        publicationStartedAt: 1234,
        threadId: 'owner',
        commit: 'a'.repeat(40),
        previousRunId: 'run-12',
        ordinal: 13,
        reconciliation: 'state' as const,
        reconciliationReason: {
          kind: 'checks-incomplete' as const,
          checks: ['tests', 'coverage'] as const,
        },
      };
      const reconciliation = { attempts: 3, migrated: true, pending };
      expect(
        await Effect.runPromise(
          fixture.store.saveControl({ ...current, revision: current.revision + 1, reconciliation })
        )
      ).toBe(true);
      const reopened = fixture.reopen();
      expect((await Effect.runPromise(reopened.readControl())).reconciliation).toEqual(
        reconciliation
      );
      expect(await Effect.runPromise(reopened.saveStage(pending))).toBe(true);
      expect(await Effect.runPromise(reopened.claimStage(7))).toBe(true);
      const restarted = fixture.reopen();
      expect(await Effect.runPromise(restarted.claimStage(7))).toBe(false);
      expect(await Effect.runPromise(restarted.readStage(7))).toEqual(pending);
      expect((await Effect.runPromise(restarted.readControl())).reconciliation).toEqual(
        reconciliation
      );
      expect(
        await Effect.runPromise(
          restarted.saveControl({
            ...current,
            revision: current.revision + 1,
            reconciliation: { attempts: 0, migrated: false },
          })
        )
      ).toBe(false);
    } finally {
      await fixture.close();
    }
  });
  it(`${name}: retains verified prerequisite identity across reopen and competing control updates`, async () => {
    const fixture = await setup();
    try {
      const current = await Effect.runPromise(fixture.store.readControl());
      const prerequisite = {
        url: 'https://github.com/rafaeltab/wallpaperdb/pull/102',
        commit: 'a'.repeat(40),
        parent: 'b'.repeat(40),
        base: 'A',
        reviewedCommit: 'c'.repeat(40),
      };
      expect(
        await Effect.runPromise(
          fixture.store.saveControl({ ...current, revision: current.revision + 1, prerequisite })
        )
      ).toBe(true);
      expect(await Effect.runPromise(fixture.reopen().readControl())).toMatchObject({
        prerequisite,
      });
      expect(
        await Effect.runPromise(
          fixture.store.saveControl({ ...current, revision: current.revision + 1 })
        )
      ).toBe(false);
      expect(await Effect.runPromise(fixture.reopen().readControl())).toMatchObject({
        prerequisite,
      });
    } finally {
      await fixture.close();
    }
  });
  it(`${name}: keeps the winning intent and one launch claim across concurrent callers and reopen`, async () => {
    const fixture = await setup();
    try {
      const intent: Intent = {
        id: '1',
        actionId: 'pinned-implementation',
        issue: 576,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/576',
        base: 'a'.repeat(40),
        basePullRequest: 102,
        prBase: 'factory/first-base',
        context: 'Only this issue',
        branch: 'factory/job-1',
        createdAt: 100,
        expectedStage: 'implementation',
      };
      expect(await Effect.runPromise(fixture.store.read())).toBeNull();
      const requests = [
        intent,
        {
          ...intent,
          id: '2',
          base: 'b'.repeat(40),
          basePullRequest: 103,
          prBase: 'factory/second-base',
          context: 'Different scope',
          branch: 'factory/job-2',
        },
      ];
      const results = await Promise.all(
        requests.map((request) => Effect.runPromise(fixture.store.reserve(request)))
      );
      expect(results.filter(Boolean)).toHaveLength(1);
      const saved = await Effect.runPromise(fixture.store.read());
      expect(saved).toEqual(requests[results.findIndex(Boolean)]);
      expect(await Effect.runPromise(fixture.reopen().read())).toEqual(saved);
      const claims = await Promise.all([
        Effect.runPromise(fixture.store.claimLaunch()),
        Effect.runPromise(fixture.reopen().claimLaunch()),
      ]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      expect(await Effect.runPromise(fixture.reopen().claimLaunch())).toBe(false);
      const wait = {
        revision: 0,
        progress: 'current-run:step-completed',
        deadline: 3600100,
        nudged: false,
      };
      expect(await Effect.runPromise(fixture.store.readWait())).toBeNull();
      const waits = await Promise.all(
        [fixture.store.saveWait(wait), fixture.reopen().saveWait({ ...wait, deadline: 999 })].map(
          (effect) => Effect.runPromise(effect)
        )
      );
      expect(waits.filter(Boolean)).toHaveLength(1);
      const savedWait = await Effect.runPromise(fixture.reopen().readWait());
      expect(savedWait).toEqual(waits[0] ? wait : { ...wait, deadline: 999 });
      expect(await Effect.runPromise(fixture.reopen().saveWait(wait))).toBe(false);
      const stage = {
        index: 1,
        stage: 'review' as const,
        observedRunId: 'answered-run-2',
        deliveryIndex: 1,
        question: { id: 'review-q', text: 'Which review option?', startedAt: 1700 },
        threadId: 'thread-1',
        commit: 'c'.repeat(40),
        previousRunId: 'run-1',
      };
      expect(await Effect.runPromise(fixture.store.readStage(1))).toBeNull();
      const writes = await Promise.all(
        [
          fixture.store.saveStage(stage),
          fixture.reopen().saveStage({ ...stage, commit: 'd'.repeat(40) }),
        ].map((effect) => Effect.runPromise(effect))
      );
      expect(writes.filter(Boolean)).toHaveLength(1);
      expect(await Effect.runPromise(fixture.reopen().readStage(1))).toEqual(
        writes[0] ? stage : { ...stage, commit: 'd'.repeat(40) }
      );
      const sends = await Promise.all(
        [fixture.store.claimStage(1), fixture.reopen().claimStage(1)].map((effect) =>
          Effect.runPromise(effect)
        )
      );
      expect(sends.filter(Boolean)).toHaveLength(1);
      expect(await Effect.runPromise(fixture.reopen().claimStage(1))).toBe(false);
      const continuation = {
        ...stage,
        index: 4,
        ordinal: 4,
        stage: 'babysitting' as const,
        continuation: true,
      };
      const pending = { ...wait, revision: 1, nudged: true, continuation };
      expect(await Effect.runPromise(fixture.store.saveWait(pending))).toBe(true);
      expect(await Effect.runPromise(fixture.reopen().readWait())).toEqual(pending);
      const bindings = await Promise.all(
        ['run-2', 'replacement'].map((runId) =>
          Effect.runPromise(fixture.store.bindRun(stage, runId))
        )
      );
      expect(bindings).toEqual([true, true]);
      const winner = bindings[0] ? 'run-2' : 'replacement';
      const loser = bindings[0] ? 'replacement' : 'run-2';
      expect(await Effect.runPromise(fixture.reopen().bindRun(stage, winner))).toBe(true);
      expect(await Effect.runPromise(fixture.reopen().bindRun(stage, loser))).toBe(true);
      const repair = { ...stage, index: 4, stage: 'babysitting' as const, ordinal: 4 };
      expect(await Effect.runPromise(fixture.store.bindRun(repair, 'repair-4', 4))).toBe(true);
      expect(await Effect.runPromise(fixture.reopen().bindRun(repair, 'watcher-5', 5))).toBe(true);
      expect(await Effect.runPromise(fixture.reopen().bindRun(repair, 'watcher-5', 5))).toBe(true);
      expect(await Effect.runPromise(fixture.reopen().bindRun(repair, 'replacement-5', 5))).toBe(
        true
      );
      expect(await Effect.runPromise(fixture.reopen().bindRun(repair, 'repair-4', 4))).toBe(true);
    } finally {
      await fixture.close();
    }
  });
  it(`${name}: retains a question-free answer observation boundary across reopen`, async () => {
    const fixture = await setup();
    try {
      const before = await Effect.runPromise(fixture.store.readControl());
      const next = {
        ...before,
        revision: before.revision + 1,
        answerWait: { index: 0, run: { id: 'run-6', ordinal: 6 }, closed: true },
      };
      expect(await Effect.runPromise(fixture.store.saveControl(next))).toBe(true);
      expect(await Effect.runPromise(fixture.reopen().readControl())).toEqual(next);
    } finally {
      await fixture.close();
    }
  });
  it(`${name}: preserves parking and serializes cancellation against delivery across reopen`, async () => {
    const fixture = await setup();
    try {
      const control = {
        revision: 0,
        cancelled: false,
        claimed: [],
        answerWait: {
          index: 0,
          run: { id: 'run-1', ordinal: 1 },
          question: { id: 'q2', text: 'Provisional decision?', startedAt: 1700 },
          closed: true,
        },
        parked: {
          closed: true,
          index: 0,
          run: { id: 'run-1', ordinal: 1 },
          question: { id: 'q', text: 'Choose?', startedAt: 1500 },
        },
      };
      expect(await Effect.runPromise(fixture.store.saveControl(control))).toBe(true);
      expect(await Effect.runPromise(fixture.reopen().readControl())).toEqual(control);
      const commands = await Promise.all([
        Effect.runPromise(fixture.store.saveControl({ ...control, revision: 1, cancelled: true })),
        Effect.runPromise(
          fixture.reopen().saveControl({
            ...control,
            revision: 1,
            parked: { index: 0, question: { id: 'new', text: 'New question' } },
          })
        ),
      ]);
      expect(commands.filter(Boolean)).toHaveLength(1);
      const saved = await Effect.runPromise(fixture.reopen().readControl());
      expect(saved).toEqual(
        commands[0]
          ? { ...control, revision: 1, cancelled: true }
          : {
              ...control,
              revision: 1,
              parked: { index: 0, question: { id: 'new', text: 'New question' } },
            }
      );
      if (!saved.cancelled)
        expect(
          await Effect.runPromise(
            fixture.store.saveControl({ ...saved, revision: 2, cancelled: true })
          )
        ).toBe(true);
      expect(await Effect.runPromise(fixture.reopen().claimStage(9))).toBe(false);
    } finally {
      await fixture.close();
    }
  });
}
