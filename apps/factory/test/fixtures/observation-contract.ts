import { Effect } from 'effect';
import { expect, it } from 'vitest';
import type {
  Facts,
  ObservationStore,
  ReportingStore,
} from '../../src/capabilities/observe/index.js';
import { parkedSnapshot, pullObservation } from './v2.js';

const facts: Facts = {
  issues: [
    {
      number: 1,
      url: 'https://github.com/rafaeltab/wallpaperdb/issues/1',
      title: 'Complete issue',
      open: true,
      candidate: true,
      labels: ['ready-for-agent'],
      assignees: ['rafaeltab'],
      projectStatus: 'Todo',
      projectPriority: 'P1',
      projectSize: 'S',
      commentCount: 4,
      blockers: [],
      parents: [],
      pullRequests: [],
    },
  ],
  pullRequests: [],
};
export function observationStoreContract(
  name: string,
  open: () => Promise<{ store: ObservationStore; close(): Promise<void> }>
) {
  it(`${name} starts with unknown external data`, async () => {
    const { store, close } = await open();
    try {
      expect(await Effect.runPromise(store.read())).toEqual({});
    } finally {
      await close();
    }
  });
  it(`${name} preserves useful facts and original dates on failed refresh, then clears failure on recovery`, async () => {
    const { store, close } = await open();
    try {
      await Effect.runPromise(store.refresh({ startedAt: 10, observedAt: 20, facts }));
      await Effect.runPromise(store.refresh({ startedAt: 30 }));
      expect(await Effect.runPromise(store.read())).toMatchObject({
        startedAt: 30,
        observedAt: 20,
        facts,
      });
      await Effect.runPromise(store.refresh({ startedAt: 30, failedAt: 40, error: 'offline' }));
      expect(await Effect.runPromise(store.read())).toMatchObject({
        observedAt: 20,
        failedAt: 40,
        error: 'offline',
        facts,
      });
      await Effect.runPromise(
        store.refresh({ startedAt: 50, observedAt: 60, facts: { issues: [], pullRequests: [] } })
      );
      expect(await Effect.runPromise(store.read())).toMatchObject({
        observedAt: 60,
        error: undefined,
        failedAt: undefined,
        facts: { issues: [], pullRequests: [] },
      });
    } finally {
      await close();
    }
  });
  it(`${name} retains pull membership, associations and dates when a refresh only reads issues`, async () => {
    const { store, close } = await open();
    const pull = pullObservation(42);
    const issue = { ...facts.issues[0], pullRequests: [42] };
    try {
      await Effect.runPromise(
        store.refresh({
          startedAt: 10,
          observedAt: 20,
          facts: { issues: [issue], pullRequests: [pull] },
        })
      );
      await Effect.runPromise(
        store.refresh({
          startedAt: 30,
          observedAt: 40,
          facts: {
            unobserved: 'pullRequests',
            issues: [{ ...issue, title: 'Updated issue', pullRequests: [] }],
            pullRequests: [],
          },
        })
      );
      expect(await Effect.runPromise(store.read())).toMatchObject({
        observedAt: 40,
        items: { 'pull:42': { observedAt: 20 } },
        facts: { issues: [{ title: 'Updated issue', pullRequests: [42] }], pullRequests: [pull] },
      });
    } finally {
      await close();
    }
  });
  it(`${name} dates worker observations independently of GitHub facts`, async () => {
    const { store, close } = await open();
    try {
      await Effect.runPromise(store.refresh({ startedAt: 10, observedAt: 20, facts }));
      await Effect.runPromise(store.jobs([{ kind: 'empty' }], 30));
      expect(await Effect.runPromise(store.read())).toMatchObject({
        observedAt: 20,
        jobsObservedAt: 30,
        jobs: [{ kind: 'empty' }],
        facts,
      });
    } finally {
      await close();
    }
  });
}

export function reportingStoreContract(
  name: string,
  open: () => Promise<{ store: ObservationStore & ReportingStore; close(): Promise<void> }>
) {
  it(`${name} retains a validated wait while publishing a replacement completed watcher`, async () => {
    const { store, close } = await open();
    try {
      const owner = parkedSnapshot(pullObservation(42), true).jobs[0];
      if (owner.kind !== 'job' || owner.execution.kind !== 'found' || !owner.delivery)
        throw new Error('Expected owner');
      const generation = await Effect.runPromise(store.begin());
      const previous = {
        ...owner,
        stageIndex: 4,
        controlRevision: 3,
        execution: {
          ...owner.execution,
          status: 'completed',
          question: undefined,
          run: { id: 'run-4', ordinal: 4 },
        },
        delivery: {
          ...owner.delivery,
          stage: 'babysitting' as const,
          activity: 'waiting-for-github' as const,
          question: undefined,
          waitStartedAt: 100,
        },
      };
      await Effect.runPromise(
        store.publish(generation, [{ kind: 'job', value: previous, at: 100, sequence: 1 }])
      );
      const next = {
        ...previous,
        controlRevision: undefined,
        execution: { ...previous.execution, run: { id: 'watcher-5', ordinal: 5 } },
        delivery: {
          stage: 'babysitting' as const,
          commit: previous.delivery.commit,
          ready: false,
          landed: false,
        },
      };
      await Effect.runPromise(
        store.publish(generation, [{ kind: 'job', value: next, at: 200, sequence: 2 }])
      );
      expect((await Effect.runPromise(store.read())).jobs).toMatchObject([
        {
          execution: { run: { id: 'watcher-5' } },
          delivery: { activity: 'waiting-for-github', waitStartedAt: 100 },
        },
      ]);
      await Effect.runPromise(
        store.publish(generation, [
          {
            kind: 'job',
            value: {
              ...next,
              controlRevision: 4,
              delivery: { ...next.delivery, ready: true },
            },
            at: 300,
            sequence: 3,
          },
        ])
      );
      const ended = (await Effect.runPromise(store.read())).jobs?.[0];
      expect(ended).toMatchObject({ delivery: { ready: true } });
      expect(ended?.kind === 'job' && ended.delivery?.activity).toBeUndefined();
    } finally {
      await close();
    }
  });

  it(`${name} keeps a ready issue's verdict while a later sync is still reporting it`, async () => {
    const { store, close } = await open();
    try {
      const evaluation = {
        allowed: false,
        blockersReady: false,
        verifiedAt: 20,
        reason: 'Blocked',
        prerequisites: [],
      };
      const decided = { ...facts.issues[0], evaluation };
      await Effect.runPromise(
        store.refresh({ startedAt: 10, observedAt: 20, facts: { ...facts, issues: [decided] } })
      );
      const generation = await Effect.runPromise(store.begin());
      await Effect.runPromise(
        store.publish(generation, [
          { kind: 'issue', value: { ...facts.issues[0], title: 'Renamed' }, at: 30, sequence: 1 },
        ])
      );
      expect((await Effect.runPromise(store.read())).facts?.issues).toMatchObject([
        { title: 'Renamed', evaluation },
      ]);
    } finally {
      await close();
    }
  });

  it(`${name} commits complete items independently, rejects delayed versions and retains success dates on failure`, async () => {
    const { store, close } = await open();
    try {
      const older = await Effect.runPromise(store.begin());
      const newer = await Effect.runPromise(store.begin());
      const issue = facts.issues[0];
      if (!issue) throw new Error('Missing issue fixture');
      await Effect.runPromise(
        store.publish(newer, [
          { kind: 'issue', value: { ...issue, title: 'New title' }, sequence: 1, at: 20 },
        ])
      );
      expect(await Effect.runPromise(store.read())).toMatchObject({
        facts: { issues: [{ title: 'New title' }] },
        items: { 'issue:1': { observedAt: 20 } },
      });
      await Effect.runPromise(
        store.publish(older, [{ kind: 'issue', value: issue, sequence: 99, at: 30 }])
      );
      await Effect.runPromise(
        store.publish(newer, [
          { kind: 'issue', value: issue, generation: older, sequence: 100, at: 31 },
        ])
      );
      await Effect.runPromise(
        store.publish(newer, [
          { kind: 'issue', value: { ...issue, number: 2 }, sequence: 2, at: 30 },
          { kind: 'failure', key: 'issue:1', error: 'offline', sequence: 2, at: 40 },
        ])
      );
      expect(await Effect.runPromise(store.read())).toMatchObject({
        facts: { issues: [{ title: 'New title' }, { number: 2 }] },
        items: {
          'issue:1': { observedAt: 20, failedAt: 40, error: 'offline' },
          'issue:2': { observedAt: 30 },
        },
      });
      await Effect.runPromise(
        store.publish(newer, [{ kind: 'issue', value: issue, sequence: 1, at: 50 }])
      );
      expect((await Effect.runPromise(store.read())).facts?.issues[0]?.title).toBe('New title');
    } finally {
      await close();
    }
  });
  it(`${name} requires authoritative completion for removal and rejects late items after membership replacement`, async () => {
    const { store, close } = await open();
    try {
      const older = await Effect.runPromise(store.begin());
      const newer = await Effect.runPromise(store.begin());
      const issue = facts.issues[0];
      if (!issue) throw new Error('Missing fixture');
      await Effect.runPromise(
        store.publish(newer, [
          { kind: 'issue', value: { ...issue, title: 'New' }, sequence: 1, at: 20 },
        ])
      );
      await Effect.runPromise(
        store.refresh({
          generation: older,
          observedAt: 30,
          facts: { issues: [], pullRequests: [] },
        })
      );
      expect((await Effect.runPromise(store.read())).facts?.issues).toMatchObject([
        { title: 'New' },
      ]);
      const latest = await Effect.runPromise(store.begin());
      await Effect.runPromise(
        store.refresh({
          generation: latest,
          observedAt: 40,
          facts: { issues: [], pullRequests: [] },
        })
      );
      await Effect.runPromise(store.begin());
      await Effect.runPromise(
        store.publish(newer, [{ kind: 'issue', value: issue, sequence: 3, at: 50 }])
      );
      expect((await Effect.runPromise(store.read())).facts?.issues).toEqual([]);
    } finally {
      await close();
    }
  });
  it(`${name} preserves newer acknowledged stages and relative run identity independently of collection completion order`, async () => {
    const { store, close } = await open();
    const intent = {
      id: 'job-one',
      issue: 1,
      issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/1',
      base: 'a'.repeat(40),
      branch: 'worker',
      context: '',
      createdAt: 0,
      expectedStage: 'implementation' as const,
    };
    const job = {
      kind: 'job' as const,
      intent,
      elapsedMs: 10,
      stageIndex: 1,
      execution: { kind: 'ambiguous' as const },
      acknowledgement: { index: 1, stage: 'review' as const, acceptedAt: 10 },
      delivery: { stage: 'review' as const, commit: intent.base, ready: false, landed: false },
    };
    try {
      const older = await Effect.runPromise(store.begin());
      const newer = await Effect.runPromise(store.begin());
      await Effect.runPromise(
        store.publish(newer, [{ kind: 'job', value: job, sequence: 1, at: 10 }])
      );
      await Effect.runPromise(
        store.publish(older, [
          { kind: 'job', value: { ...job, stageIndex: 0 }, sequence: 99, at: 20 },
        ])
      );
      const later = await Effect.runPromise(store.begin());
      await Effect.runPromise(
        store.publish(later, [
          { kind: 'job', value: { ...job, stageIndex: 0 }, sequence: 1, at: 20 },
        ])
      );
      expect((await Effect.runPromise(store.read())).jobs).toMatchObject([
        { stageIndex: 1, acknowledgement: { index: 1 } },
      ]);
      const execution = {
        kind: 'found' as const,
        threadId: 'thread',
        status: 'running',
        worktree: '/worker',
        branch: 'worker',
        model: 'gpt-6.1-sol',
        run: { id: 'run-8', ordinal: 8 },
      };
      await Effect.runPromise(
        store.publish(later, [
          {
            kind: 'job',
            value: { ...job, execution, acknowledgement: undefined },
            sequence: 2,
            at: 30,
          },
        ])
      );
      const latest = await Effect.runPromise(store.begin());
      for (const run of [{ id: 'run-7', ordinal: 7 }]) {
        await Effect.runPromise(
          store.publish(latest, [
            {
              kind: 'job',
              value: { ...job, execution: { ...execution, run } },
              sequence: 1,
              at: 40,
            },
          ])
        );
      }
      expect((await Effect.runPromise(store.read())).jobs).toMatchObject([
        {
          execution: { run: { id: 'run-8', ordinal: 8 } },
          acknowledgement: { stage: 'review', index: 1, acceptedAt: 10 },
        },
      ]);
      await Effect.runPromise(
        store.publish(latest, [
          {
            kind: 'job',
            value: {
              ...job,
              execution: { ...execution, run: { id: 'replacement-8', ordinal: 8 } },
            },
            sequence: 2,
            at: 45,
          },
        ])
      );
      expect((await Effect.runPromise(store.read())).jobs).toMatchObject([
        { execution: { run: { id: 'replacement-8', ordinal: 8 } }, delivery: { ready: false } },
      ]);
      await Effect.runPromise(
        store.publish(latest, [
          {
            kind: 'job',
            value: { ...job, execution: { ...execution, status: 'completed' } },
            sequence: 3,
            at: 46,
          },
        ])
      );
      const delayed = await Effect.runPromise(store.begin());
      await Effect.runPromise(
        store.publish(delayed, [
          {
            kind: 'job',
            value: { ...job, execution },
            sequence: 1,
            at: 47,
          },
        ])
      );
      expect((await Effect.runPromise(store.read())).jobs).toMatchObject([
        { execution: { status: 'completed', run: { id: 'run-8' } } },
      ]);
      await Effect.runPromise(
        store.publish(delayed, [
          {
            kind: 'job',
            value: { ...job, execution: { ...execution, run: { id: 'run-9', ordinal: 9 } } },
            sequence: 2,
            at: 48,
          },
        ])
      );
      expect((await Effect.runPromise(store.read())).jobs).toMatchObject([
        { execution: { status: 'running', run: { id: 'run-9' } } },
      ]);
      const failed = { ...execution, status: 'failed', run: { id: 'run-9', ordinal: 9 } };
      await Effect.runPromise(
        store.publish(delayed, [
          {
            kind: 'job',
            value: {
              ...job,
              controlRevision: 3,
              execution: failed,
              resume: { index: 1, runId: 'run-9', revision: 3 },
            },
            sequence: 3,
            at: 49,
          },
        ])
      );
      const provisional = await Effect.runPromise(store.begin());
      await Effect.runPromise(
        store.publish(provisional, [
          { kind: 'job', value: { ...job, execution: failed }, sequence: 1, at: 49 },
        ])
      );
      expect((await Effect.runPromise(store.read())).jobs).toMatchObject([
        { execution: { status: 'failed' }, resume: { runId: 'run-9', revision: 3 } },
      ]);
      await Effect.runPromise(
        store.publish(provisional, [
          {
            kind: 'job',
            value: { ...job, execution: { ...failed, status: 'completed' } },
            sequence: 2,
            at: 49,
          },
        ])
      );
      expect((await Effect.runPromise(store.read())).jobs).toMatchObject([
        { execution: { status: 'completed' } },
      ]);
      await Effect.runPromise(store.jobs([], 50));
      expect((await Effect.runPromise(store.read())).jobs).toMatchObject([
        { intent: { id: 'job-one' } },
      ]);
    } finally {
      await close();
    }
  });
  it.each(['replacement', 'closure', 'answer', 'timing'] as const)(
    `${name} retains changed same-run question facts from provisional reports: %s`,
    async (change) => {
      const { store, close } = await open();
      try {
        const job = parkedSnapshot(pullObservation(42), false).jobs[0];
        if (job.kind !== 'job' || job.execution.kind !== 'found') throw new Error('Expected job');
        const execution = {
          ...job.execution,
          status: 'waiting-for-input',
          run: { id: 'run-2', ordinal: 2 },
          question: { id: 'q1', text: 'First decision', startedAt: 1000 },
        };
        const first = await Effect.runPromise(store.begin());
        await Effect.runPromise(
          store.publish(first, [
            {
              kind: 'job',
              sequence: 1,
              at: 10,
              value: { ...job, stageIndex: 1, controlRevision: 1, execution },
            },
          ])
        );
        const updated = {
          ...execution,
          question:
            change === 'replacement'
              ? { id: 'q2', text: 'Replacement decision', startedAt: 2000 }
              : change === 'timing'
                ? { ...execution.question, startedAt: 2000 }
                : undefined,
          closedQuestions: change === 'closure' ? ['q1'] : undefined,
          answeredQuestions: change === 'answer' ? ['q1'] : undefined,
        };
        const next = await Effect.runPromise(store.begin());
        await Effect.runPromise(
          store.publish(next, [
            {
              kind: 'job',
              sequence: 1,
              at: 20,
              value: { ...job, stageIndex: 1, execution: updated },
            },
          ])
        );
        const retained = (await Effect.runPromise(store.read())).jobs?.[0];
        if (retained?.kind !== 'job' || retained.execution.kind !== 'found')
          throw new Error('Expected retained observation');
        if (change === 'replacement')
          expect(retained.execution.question).toEqual({
            id: 'q2',
            text: 'Replacement decision',
            startedAt: 2000,
          });
        if (change === 'timing') expect(retained.execution.question?.startedAt).toBe(2000);
        if (change === 'closure') expect(retained.execution.closedQuestions).toEqual(['q1']);
        if (change === 'answer') expect(retained.execution.answeredQuestions).toEqual(['q1']);
        await Effect.runPromise(
          store.publish(next, [
            {
              kind: 'job',
              sequence: 2,
              at: 30,
              value: {
                ...job,
                stageIndex: 1,
                execution: { ...execution, run: { id: 'old-run', ordinal: 1 } },
              },
            },
          ])
        );
        expect((await Effect.runPromise(store.read())).jobs).toEqual([retained]);
      } finally {
        await close();
      }
    }
  );
  it(`${name} does not restore ancestry verified against an older PR comparison`, async () => {
    const { store, close } = await open();
    const pull = (
      number: number,
      head: string,
      base: string
    ): import('../../src/capabilities/observe/index.js').PullObservation => ({
      number,
      url: `https://github.com/rafaeltab/wallpaperdb/pull/${number}`,
      state: 'OPEN',
      head,
      base,
      headBranch: `branch-${number}`,
      baseBranch: 'main',
      linkedIssues: [],
      crossReferencedIssues: [],
      review: 'UNKNOWN',
      ci: 'UNKNOWN',
      evidenceHead: head,
    });
    try {
      const older = await Effect.runPromise(store.begin());
      const newer = await Effect.runPromise(store.begin());
      await Effect.runPromise(
        store.publish(newer, [
          { kind: 'pull', value: pull(2, 'c', 'different-base'), sequence: 1, at: 20 },
        ])
      );
      await Effect.runPromise(
        store.refresh({
          generation: older,
          observedAt: 30,
          facts: {
            issues: [],
            pullRequests: [pull(1, 'a', 'main'), pull(2, 'b', 'a')],
            verifiedPrBases: [{ base: 1, tip: 2 }],
          },
        })
      );
      expect((await Effect.runPromise(store.read())).facts?.verifiedPrBases).toEqual([]);
    } finally {
      await close();
    }
  });
  it(`${name} retains an overlapping job failure after metadata collection completes`, async () => {
    const { store, close } = await open();
    try {
      const job = parkedSnapshot(pullObservation(42), false).jobs[0];
      if (job?.kind !== 'job') throw new Error('Missing job fixture');
      const jobGeneration = await Effect.runPromise(store.begin());
      await Effect.runPromise(
        store.publish(jobGeneration, [{ kind: 'job', value: job, sequence: 1, at: 10 }])
      );
      const metadataGeneration = await Effect.runPromise(store.begin());
      await Effect.runPromise(
        store.refresh({
          generation: metadataGeneration,
          observedAt: 20,
          facts: { issues: [], pullRequests: [] },
        })
      );
      await Effect.runPromise(
        store.publish(jobGeneration, [
          { kind: 'failure', key: 'job:parked-owner', sequence: 2, at: 30, error: 'offline' },
        ])
      );
      expect(await Effect.runPromise(store.read())).toMatchObject({
        jobsObservedAt: 10,
        jobs: [{ intent: { id: 'parked-owner' } }],
        items: { 'job:parked-owner': { observedAt: 10, failedAt: 30, error: 'offline' } },
      });
    } finally {
      await close();
    }
  });
  it(`${name} rejects buffered observations behind authoritative completion but accepts the next collection`, async () => {
    const { store, close } = await open();
    try {
      const issue = facts.issues[0];
      if (!issue) throw new Error('Missing fixture');
      const generation = await Effect.runPromise(store.begin());
      await Effect.runPromise(store.refresh({ generation, observedAt: 50, facts }));
      await Effect.runPromise(
        store.publish(generation, [
          { kind: 'issue', value: { ...issue, title: 'Late buffered' }, sequence: 2, at: 45 },
        ])
      );
      expect(await Effect.runPromise(store.read())).toMatchObject({
        facts: { issues: [{ title: 'Complete issue' }] },
        items: { 'issue:1': { observedAt: 50 } },
      });
      const next = await Effect.runPromise(store.begin());
      await Effect.runPromise(
        store.publish(next, [
          { kind: 'issue', value: { ...issue, title: 'Next collection' }, sequence: 1, at: 60 },
        ])
      );
      expect(await Effect.runPromise(store.read())).toMatchObject({
        facts: { issues: [{ title: 'Next collection' }] },
        items: { 'issue:1': { observedAt: 60 } },
      });
    } finally {
      await close();
    }
  });
  it(`${name} retains association membership until authoritative refresh and invalidates ancestry when an incremental PR comparison changes`, async () => {
    const { store, close } = await open();
    try {
      const generation = await Effect.runPromise(store.begin());
      await Effect.runPromise(
        store.refresh({
          generation,
          observedAt: 10,
          facts: {
            issues: [],
            pullRequests: [
              pullObservation(1),
              pullObservation(2, {
                head: 'c'.repeat(40),
                evidenceHead: 'c'.repeat(40),
                base: 'a'.repeat(40),
                linkedIssues: [1],
                crossReferencedIssues: [1],
              }),
            ],
            verifiedPrBases: [{ base: 1, tip: 2 }],
          },
        })
      );
      const next = await Effect.runPromise(store.begin());
      await Effect.runPromise(
        store.publish(next, [
          {
            kind: 'pull',
            value: pullObservation(2, {
              head: 'd'.repeat(40),
              evidenceHead: 'd'.repeat(40),
              linkedIssues: [2],
              crossReferencedIssues: [2],
            }),
            sequence: 1,
            at: 20,
          },
        ])
      );
      const observed = await Effect.runPromise(store.read());
      expect(
        observed.facts?.pullRequests.find((pr) => pr.number === 2)?.crossReferencedIssues
      ).toEqual(expect.arrayContaining([1, 2]));
      expect(observed.facts?.pullRequests.find((pr) => pr.number === 2)?.linkedIssues).toEqual(
        expect.arrayContaining([1, 2])
      );
      expect(observed.facts?.verifiedPrBases).toEqual([]);
      await Effect.runPromise(
        store.refresh({
          generation: next,
          observedAt: 30,
          facts: {
            issues: [],
            pullRequests: [pullObservation(2, { linkedIssues: [2], crossReferencedIssues: [2] })],
            verifiedPrBases: [],
          },
        })
      );
      expect((await Effect.runPromise(store.read())).facts?.pullRequests).toMatchObject([
        { number: 2, linkedIssues: [2], crossReferencedIssues: [2] },
      ]);
    } finally {
      await close();
    }
  });
}
