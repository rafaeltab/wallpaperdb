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
import { expect, it, vi } from 'vitest';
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

const controlled = (concurrency: number, jobsObservedAt: number): ScheduleSnapshot => ({
  ...initial,
  state: { ...initial.state, concurrency },
  observations: { ...initial.observations, jobsObservedAt },
});

it(
  'shows every rapid change to five polling tabs between idle confirmations',
  drivingAdapterUnitTests,
  async () => {
    const board = await liveBoard({ scopeId: 'five-tabs', initial: controlled(1, 1000) });
    const app = factoryServer(board);
    const tabs = Array.from({ length: 5 }, () => ({ etag: '', shown: 0, bodies: 0 }));
    const poll = async (tab: (typeof tabs)[number]) => {
      const response = await app.inject({
        url: '/api/v2/board',
        headers: tab.etag ? { 'if-none-match': tab.etag } : {},
      });
      if (response.statusCode === 304) return;
      const { limit } = response.json<FactoryV2Snapshot>().meta.factory.concurrency;
      tab.shown = limit.kind === 'limited' ? limit.maximum : -1;
      tab.etag = String(response.headers.etag);
      tab.bodies++;
    };
    try {
      for (let step = 1; step <= 20; step++) {
        // Polls race the publication, so some tabs read just before it and some just after.
        await Promise.all([
          ...tabs.slice(0, 3).map(poll),
          board.publish(controlled(step, step * 1000)),
          ...tabs.slice(3).map(poll),
        ]);
        await board.publish(controlled(step, step * 1000 + 500));
        await Promise.all(tabs.map(poll));
        expect(tabs.map((tab) => tab.shown)).toEqual(tabs.map(() => step));
      }
      // One body per revision: no change was missed and no idle confirmation was resent.
      expect(tabs.map((tab) => tab.bodies)).toEqual(tabs.map(() => 20));
    } finally {
      await app.close();
    }
  }
);

it(
  'sends event-stream and long-poll clients the next real change and no idle confirmation',
  drivingAdapterUnitTests,
  async () => {
    const board = await liveBoard({ scopeId: 'idle-stream', initial: controlled(1, 1000) });
    const subscribe = vi.spyOn(board, 'subscribe');
    const app = factoryServer(board);
    const from = board.snapshot().cursor;
    const query = `after=${encodeURIComponent(from)}`;
    try {
      const origin = await app.listen({ host: '127.0.0.1', port: 0 });
      const stream = await fetch(`${origin}/api/v2/board/events?${query}`);
      const longPoll = fetch(`${origin}/api/v2/board/changes?${query}&waitMs=20000`);
      await vi.waitFor(() => expect(subscribe).toHaveBeenCalledTimes(2));
      for (const at of [2000, 3000, 4000]) await board.publish(controlled(1, at));
      await board.publish(controlled(2, 5000));

      const change = { fromCursor: from, toCursor: board.snapshot().cursor };
      expect(await (await longPoll).json()).toMatchObject({ kind: 'changes', batches: [change] });
      let received = '';
      for await (const chunk of (stream.body ?? new ReadableStream()).pipeThrough(
        new TextDecoderStream()
      )) {
        received += chunk;
        if (/^data: .*\n\n/m.test(received)) break;
      }
      expect(received.match(/^event: .*/gm)).toEqual(['event: change']);
      const data = JSON.parse(/^data: (.*)$/m.exec(received)?.[1] ?? 'null');
      expect(data).toMatchObject({
        ...change,
        meta: { factory: { concurrency: { limit: { maximum: 2 } } } },
      });
    } finally {
      await app.close();
    }
  }
);
