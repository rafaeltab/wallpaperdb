import type { FactoryV2Snapshot } from '@wallpaperdb/factory-http-contract';
import { BoardCommands, BoardStore, makeBoard } from '@wallpaperdb/factory-capabilities/board';
import { Time } from '@wallpaperdb/factory-capabilities/job';
import type { ScheduleSnapshot } from '@wallpaperdb/factory-capabilities/observe';
import {
  controlledBoardStore,
  drivingAdapterUnitTests,
  parkedSnapshot,
  pullObservation,
} from '@wallpaperdb/factory-test-fixtures';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { factoryServer, liveV2Data } from '../src/http/index.js';

const initial: ScheduleSnapshot = {
  state: { revision: -1, paused: true, concurrency: 1, allowance: 3, admissions: [] },
  jobs: [],
  localWork: [],
  observations: { state: 'initial', stale: false },
};

async function liveBoard(config: { scopeId: string; initial: ScheduleSnapshot }) {
  const board = await Effect.runPromise(
    makeBoard({ ...config, epoch: 'test' }).pipe(
      Effect.provideService(BoardStore, controlledBoardStore()),
      Effect.provideService(BoardCommands, {
        execute: () => Effect.succeed({ state: 'rejected', result: null, reasons: [] }),
      }),
      Effect.provideService(Time, { now: () => Effect.succeed(1000) })
    )
  );
  return {
    ...liveV2Data(board, Effect.runPromise, () => {}),
    publish: (input: ScheduleSnapshot) => Effect.runPromise(board.publish(input)),
  };
}

it(
  'answers an idle poll without a body and still dates the latest job confirmation',
  drivingAdapterUnitTests,
  async () => {
    const confirmed = (jobsObservedAt: number): ScheduleSnapshot => ({
      ...initial,
      observations: { ...initial.observations, jobsObservedAt },
    });
    const board = await liveBoard({ scopeId: 'idle-poll', initial: confirmed(2000) });
    const app = factoryServer(board);
    const header = 'x-factory-observed-at';
    try {
      const first = await app.inject('/api/v2/board');
      expect(first.headers[header]).toBe('1970-01-01T00:00:02.000Z');

      await board.publish(confirmed(3000));
      const poll = await app.inject({
        url: '/api/v2/board',
        headers: { 'if-none-match': first.headers.etag },
      });
      expect(poll.statusCode).toBe(304);
      expect(poll.headers[header]).toBe('1970-01-01T00:00:03.000Z');
      const cursor = first.json<FactoryV2Snapshot>().cursor;
      const changes = await app.inject(`/api/v2/board/changes?after=${encodeURIComponent(cursor)}`);
      expect(changes.json()).toEqual({ kind: 'unchanged', cursor });
      expect(changes.headers[header]).toBe('1970-01-01T00:00:03.000Z');
    } finally {
      await app.close();
    }
  }
);

it(
  'applies a publication once its confirmation passes the PR metadata it competes with',
  drivingAdapterUnitTests,
  async () => {
    const pull = pullObservation(2, { ci: 'PENDING' });
    const parked = { ...parkedSnapshot(pull, true), localWork: [] };
    const source = parked.jobs[0];
    if (source.kind !== 'job' || source.execution.kind !== 'found') throw new Error('Missing job');
    const pr = {
      kind: 'found' as const,
      url: pull.url,
      commit: pull.head,
      base: 'main',
      mergeability: 'conflicting' as const,
      ready: false,
      landed: false,
    };
    const execution = {
      ...source.execution,
      status: 'completed',
      manual: { runId: 'manual-9' },
    };
    const confirmed = (jobsObservedAt: number): ScheduleSnapshot => ({
      ...parked,
      jobs: [
        {
          ...source,
          resume: undefined,
          execution,
          delivery: { stage: 'ci', commit: pull.head, ready: false, landed: false, pr },
        },
      ],
      observations: { ...parked.observations, observedAt: 2000, jobsObservedAt },
    });
    const board = await liveBoard({ scopeId: 'late-confirmation', initial: confirmed(1000) });
    const status = () =>
      board.snapshot().entities.items['item:pr:rafaeltab/wallpaperdb/2'].status.code;
    expect(status()).toBe('ci-running');
    await board.publish(confirmed(3000));
    expect(status()).toBe('conflict');
  }
);
