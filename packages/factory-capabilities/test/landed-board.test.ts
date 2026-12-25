import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { BoardCommands, BoardStore, makeBoard } from '../src/capabilities/board/index.js';
import { Time } from '../src/capabilities/job/index.js';
import type { ScheduleSnapshot } from '../src/capabilities/observe/index.js';
import { controlledBoardStore } from './fixtures/board-store.js';
import { parkedSnapshot, pullObservation } from './fixtures/v2.js';
import { capabilityTests } from './helpers/tags.js';

const landedCommit = 'c'.repeat(40);

/** A sync read the open pull request before its last push, and finished after the job landed. */
function landedSnapshot(landed: boolean): ScheduleSnapshot {
  const pull = pullObservation(2, { ci: 'FAILURE', mergeability: 'CONFLICTING' });
  const parked = parkedSnapshot(pull, true);
  const [job] = parked.jobs;
  if (job.kind !== 'job') throw new Error('Missing job');
  const observed = (observedAt: number) => ({
    generation: 1,
    sequence: 1,
    attemptedAt: observedAt,
    observedAt,
  });
  return {
    ...parked,
    jobs: [
      {
        ...job,
        resume: undefined,
        execution: { kind: 'unverified', threadId: 't1', status: 'completed' },
        delivery: {
          stage: 'ci',
          commit: landedCommit,
          ready: false,
          landed,
          active: false,
          pr: {
            kind: 'found',
            url: pull.url,
            commit: landedCommit,
            base: 'main',
            ready: false,
            landed,
          },
        },
      },
    ],
    localWork: [],
    observations: {
      ...parked.observations,
      items: { 'pull:2': observed(3000), 'job:parked-owner': observed(2500) },
    },
  };
}

it.each([
  { evidence: 'the landed commit', landed: true, conflict: false },
  { evidence: 'newer metadata for an open publication', landed: false, conflict: true },
])('decides a card from $evidence', capabilityTests, async ({ landed, conflict }) => {
  const board = await Effect.runPromise(
    makeBoard({ scopeId: 'landed', epoch: 'test', initial: landedSnapshot(landed) }).pipe(
      Effect.provideService(BoardStore, controlledBoardStore()),
      Effect.provideService(BoardCommands, {
        execute: () => Effect.succeed({ state: 'rejected', result: null, reasons: [] }),
      }),
      Effect.provideService(Time, { now: () => Effect.succeed(4000) })
    )
  );
  try {
    const card = board.snapshot().entities.items['item:pr:rafaeltab/wallpaperdb/2'];
    expect(card.status.code === 'conflict').toBe(conflict);
  } finally {
    board.close();
  }
});
