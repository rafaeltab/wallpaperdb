import { Effect } from 'effect';
import { expect, it } from 'vitest';
import type {
  ActionId,
  BoardRecord,
  BoardStore,
  CommandRecord,
  EntityId,
} from '../../src/capabilities/board/index.js';

function sampleBoardRecord(cursor: string, revision: number): BoardRecord {
  return {
    inputVersion: `input-${revision}`,
    details: {},
    history: [],
    snapshot: {
      scopeId: 'contract-scope',
      cursor,
      committedAt: '2026-01-01T00:00:00.000Z',
      meta: {
        coverage: { state: 'complete', reasons: [], unresolvedIssueIds: [] },
        diagnostics: [],
        currentPlanId: null,
        factory: {
          id: 'factory:contract-scope',
          version: `v${revision}`,
          paused: false,
          planning: {
            maximumAttempts: 3,
            consecutiveModelDeadlineFailures: 0,
            pendingNoticeCount: 0,
            notice: null,
          },
          concurrency: { limit: { kind: 'limited', maximum: 2 }, occupied: 0 },
          admission: { limit: { kind: 'limited', maximum: 4 }, consumed: 0 },
          actionIds: [],
        },
      },
      entities: {
        repositories: {},
        sources: {},
        users: {},
        labels: {},
        issues: {},
        pullRequests: {},
        relationships: {},
        stacks: {},
        threads: {},
        jobs: {},
        items: {},
        actions: {},
        plans: {},
      },
    },
  };
}

function sampleConfigureCommand(
  commandId: string,
  state: 'accepted' | 'running' | 'succeeded' = 'accepted',
  options?: {
    planId?: EntityId<'plan'>;
    basis?: CommandRecord['basis'];
  }
): CommandRecord {
  const actionId: ActionId = 'action:factory:configure';
  return {
    basis: options?.basis ?? null,
    planningNotice: null,
    retryTarget: null,
    request: {
      commandId,
      actionId,
      kind: 'configure',
      precondition: 'pre-1',
      payload: {
        paused: true,
        concurrency: { kind: 'limited', maximum: 2 },
        admissionAllowance: { kind: 'limited', maximum: 4 },
      },
    },
    receipt: {
      commandId,
      actionId,
      state,
      version: 'v1',
      acceptedAt: '2026-01-01T00:00:00.000Z',
      completedAt: state === 'succeeded' ? '2026-01-01T00:00:01.000Z' : null,
      result: options?.planId ? { planId: options.planId } : null,
      resultingCursor: null,
      reasons: [],
    },
  };
}

function sampleRetryCommand(
  commandId: string,
  actionId: ActionId,
  precondition: string,
  state: 'accepted' | 'running' | 'rejected' = 'accepted',
  reasons: CommandRecord['receipt']['reasons'] = []
): CommandRecord {
  return {
    basis: null,
    planningNotice: null,
    retryTarget: null,
    request: {
      commandId,
      actionId,
      kind: 'retry',
      precondition,
      payload: {},
    },
    receipt: {
      commandId,
      actionId,
      state,
      version: 'v1',
      acceptedAt: '2026-01-01T00:00:00.000Z',
      completedAt: state === 'rejected' ? '2026-01-01T00:00:01.000Z' : null,
      result: null,
      resultingCursor: null,
      reasons,
    },
  };
}

export function boardContract(
  name: string,
  setup: () => Promise<{
    store: BoardStore;
    reopen: () => BoardStore;
    close: () => Promise<void>;
  }>
) {
  it(`${name}: saves and compares board snapshots by expected cursor across reopen`, async () => {
    const fixture = await setup();
    try {
      expect(await Effect.runPromise(fixture.store.read())).toBeUndefined();
      const first = sampleBoardRecord('cursor-1', 1);
      const second = sampleBoardRecord('cursor-2', 2);

      expect(await Effect.runPromise(fixture.store.save(first, 'wrong-cursor'))).toBe(false);
      expect(await Effect.runPromise(fixture.store.save(first, null))).toBe(true);
      expect(await Effect.runPromise(fixture.reopen().read())).toEqual(first);

      expect(await Effect.runPromise(fixture.reopen().save(second, null))).toBe(false);
      expect(await Effect.runPromise(fixture.reopen().save(second, 'cursor-1'))).toBe(true);
      expect(await Effect.runPromise(fixture.reopen().read())).toEqual(second);
    } finally {
      await fixture.close();
    }
  });

  it(`${name}: accepts, claims once, finishes commands, exposes plan basis, and rejects finishing unknown commands`, async () => {
    const fixture = await setup();
    try {
      const id = '11111111-1111-4111-8111-111111111111';
      const basis = {
        boardCursor: 'cursor-1',
        inputVersion: 'input-1',
        controlVersion: 'ctrl-1',
      };
      const accepted = sampleConfigureCommand(id, 'accepted', { basis });
      expect(await Effect.runPromise(fixture.store.accept(accepted))).toBe(true);
      expect(await Effect.runPromise(fixture.reopen().accept(accepted))).toBe(false);
      expect(await Effect.runPromise(fixture.reopen().command(id))).toEqual(accepted);

      const running = sampleConfigureCommand(id, 'running', { basis });
      expect(await Effect.runPromise(fixture.store.claim(running))).toBe(true);
      expect(await Effect.runPromise(fixture.reopen().claim(running))).toBe(false);

      const finished = sampleConfigureCommand(id, 'succeeded', { planId: 'plan:attempt-1', basis });
      await Effect.runPromise(fixture.store.finish(finished));
      expect(await Effect.runPromise(fixture.reopen().command(id))).toEqual(finished);
      expect(await Effect.runPromise(fixture.reopen().planBasis('plan:attempt-1'))).toEqual(basis);
      expect(await Effect.runPromise(fixture.reopen().planBasis('plan:missing'))).toBeUndefined();

      const unknown = sampleConfigureCommand('22222222-2222-4222-8222-222222222222', 'succeeded');
      await expect(Effect.runPromise(fixture.store.finish(unknown))).rejects.toMatchObject({
        _tag: 'Unavailable',
      });
    } finally {
      await fixture.close();
    }
  });

  it(`${name}: settles pending commands on restart without disturbing completed commands`, async () => {
    const fixture = await setup();
    try {
      const acceptedId = '33333333-3333-4333-8333-333333333331';
      const runningId = '33333333-3333-4333-8333-333333333332';
      const doneId = '33333333-3333-4333-8333-333333333333';

      expect(
        await Effect.runPromise(fixture.store.accept(sampleConfigureCommand(acceptedId)))
      ).toBe(true);
      expect(await Effect.runPromise(fixture.store.accept(sampleConfigureCommand(runningId)))).toBe(
        true
      );
      expect(
        await Effect.runPromise(fixture.store.claim(sampleConfigureCommand(runningId, 'running')))
      ).toBe(true);
      expect(await Effect.runPromise(fixture.store.accept(sampleConfigureCommand(doneId)))).toBe(
        true
      );
      await Effect.runPromise(fixture.store.finish(sampleConfigureCommand(doneId, 'succeeded')));

      const unstarted = { code: 'interrupted-before-start', message: 'Process restarted' };
      const started = { code: 'interrupted-after-start', message: 'Execution outcome uncertain' };
      await Effect.runPromise(
        fixture.reopen().interruptPending({ unstarted, started }, '2026-01-01T00:05:00.000Z')
      );

      const reopened = fixture.reopen();
      expect((await Effect.runPromise(reopened.command(acceptedId)))?.receipt).toMatchObject({
        state: 'rejected',
        version: 'v1-restart',
        completedAt: '2026-01-01T00:05:00.000Z',
        reasons: [unstarted],
      });
      expect((await Effect.runPromise(reopened.command(runningId)))?.receipt).toMatchObject({
        state: 'uncertain',
        version: 'v1-restart',
        reasons: [started],
      });
      expect((await Effect.runPromise(reopened.command(doneId)))?.receipt).toMatchObject({
        state: 'succeeded',
        version: 'v1',
      });
    } finally {
      await fixture.close();
    }
  });

  it(`${name}: enforces exclusive retry opportunity and releases only on pre-claim stale or interrupted rejection`, async () => {
    const fixture = await setup();
    try {
      const retry1 = '44444444-4444-4444-8444-444444444441';
      const retry2 = '44444444-4444-4444-8444-444444444442';
      const retry3 = '44444444-4444-4444-8444-444444444443';

      expect(
        await Effect.runPromise(
          fixture.store.accept(sampleRetryCommand(retry1, 'action:retry:1', 'pre-retry'))
        )
      ).toBe(true);
      // Distinct UUID for same retry action/precondition is rejected while retry1 is pending.
      expect(
        await Effect.runPromise(
          fixture.reopen().accept(sampleRetryCommand(retry2, 'action:retry:1', 'pre-retry'))
        )
      ).toBe(false);

      // Restart before claim rejects retry1 with interrupted-before-start, freeing the opportunity.
      await Effect.runPromise(
        fixture.reopen().interruptPending(
          {
            unstarted: { code: 'interrupted-before-start', message: 'Unstarted' },
            started: { code: 'interrupted-after-start', message: 'Started' },
          },
          '2026-01-01T00:05:00.000Z'
        )
      );
      expect(
        await Effect.runPromise(
          fixture.reopen().accept(sampleRetryCommand(retry2, 'action:retry:1', 'pre-retry'))
        )
      ).toBe(true);

      // Claiming retry2 consumes the opportunity even if retry2 finishes as stale-action rejected.
      expect(
        await Effect.runPromise(
          fixture.store.claim(sampleRetryCommand(retry2, 'action:retry:1', 'pre-retry', 'running'))
        )
      ).toBe(true);
      await Effect.runPromise(
        fixture.store.finish(
          sampleRetryCommand(retry2, 'action:retry:1', 'pre-retry', 'rejected', [
            { code: 'stale-action', message: 'Stale after claim' },
          ])
        )
      );
      expect(
        await Effect.runPromise(
          fixture.reopen().accept(sampleRetryCommand(retry3, 'action:retry:1', 'pre-retry'))
        )
      ).toBe(false);
    } finally {
      await fixture.close();
    }
  });
}
