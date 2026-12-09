import { controlledThreads } from './fixtures/thread-store.js';
import { threadStoreContract } from './fixtures/thread-store-contract.js';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { describe, expect, it } from 'vitest';
import { Time, Unavailable } from '../src/capabilities/job/index.js';
import {
  LocalSnapshot,
  ObservationStore,
  Threads,
  ThreadsLive,
  ThreadSource,
  ThreadStore,
  type ThreadState,
} from '../src/capabilities/observe/index.js';
import { capabilityTests, drivenAdapterUnitTests } from './helpers/tags.js';
it(
  'keeps last-known thread metadata dated on failure and never calls T3 from reads',
  capabilityTests,
  async () => {
    const store = controlledThreads();
    let now = 100;
    let calls = 0;
    const gate: { release?: () => void } = {};
    const release = () => gate.release?.();
    const runtime = ManagedRuntime.make(
      ThreadsLive.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(LocalSnapshot, {
              read: () =>
                Effect.succeed({
                  state: {
                    revision: 0,
                    concurrency: 1,
                    allowance: 0,
                    paused: true,
                    admissions: [],
                  },
                  entries: [],
                }),
            }),
            Layer.succeed(ObservationStore, {
              read: () => Effect.succeed({}),
              refresh: () => Effect.void,
              jobs: () => Effect.void,
            }),
            Layer.succeed(Time, { now: () => Effect.succeed(now) }),
            Layer.succeed(ThreadStore, store),
            Layer.succeed(ThreadSource, {
              read: () => {
                calls++;
                return Effect.promise(
                  () =>
                    new Promise<void>((resolve) => {
                      gate.release = resolve;
                    })
                ).pipe(
                  Effect.flatMap(() =>
                    calls === 1
                      ? Effect.succeed({
                          environmentId: 'env',
                          projectId: 'project',
                          threads: [
                            {
                              threadId: 't',
                              title: 'Issue #648 is only a title',
                              createdAt: null,
                              updatedAt: null,
                              status: 'running',
                              branch: null,
                              worktree: null,
                              pullRequests: [],
                            },
                          ],
                        })
                      : Effect.fail(new Unavailable({ operation: 't3-metadata', cause: 'secret' }))
                  )
                );
              },
            })
          )
        )
      )
    );
    try {
      const service = await runtime.runPromise(Threads);
      expect((await runtime.runPromise(service.snapshot())).state).toBe('initial');
      const first = runtime.runPromise(service.refresh());
      await expect.poll(() => !!gate.release).toBe(true);
      expect(await runtime.runPromise(service.snapshot())).toMatchObject({
        refreshActive: true,
        startedAt: 100,
      });
      release();
      await first;
      expect(await runtime.runPromise(service.snapshot())).toMatchObject({
        state: 'current',
        refreshActive: false,
        observedAt: 100,
        facts: { environmentId: 'env' },
      });
      // A new attempt may start at the exact same clock tick as prior completion.
      gate.release = undefined;
      const failed = runtime.runPromise(service.refresh());
      await expect.poll(() => !!gate.release).toBe(true);
      expect(await runtime.runPromise(service.snapshot())).toMatchObject({
        state: 'loading',
        refreshActive: true,
        startedAt: 100,
      });
      now = 300_000;
      release();
      await failed;
      expect(await runtime.runPromise(service.snapshot())).toMatchObject({
        state: 'error',
        refreshActive: false,
        stale: true,
        observedAt: 100,
        failedAt: 300_000,
        error: 't3-metadata',
        facts: { threads: [{ threadId: 't' }] },
      });
      expect(calls).toBe(2);
      gate.release = undefined;
      const abort = new AbortController();
      const interrupted = runtime.runPromise(service.refresh(), { signal: abort.signal });
      const outcome = interrupted.catch(() => undefined);
      await expect.poll(() => !!gate.release).toBe(true);
      expect((await runtime.runPromise(service.snapshot())).refreshActive).toBe(true);
      abort.abort();
      await outcome;
      expect((await runtime.runPromise(service.snapshot())).refreshActive).toBe(false);
      expect(calls).toBe(3);
    } finally {
      release();
      await runtime.dispose();
    }
  }
);

it.each([
  {
    name: 'closing references for multiple issues without a local binding',
    observed: true,
    linkedIssues: [648, 649],
    expected: 'evidenced',
  },
  {
    name: 'pull request with no closing reference',
    observed: true,
    linkedIssues: [],
    expected: 'absent',
  },
  { name: 'missing pull request', observed: false, linkedIssues: [], expected: 'unavailable' },
  {
    name: 'same number with a different pull request URL',
    observed: true,
    differentUrl: true,
    linkedIssues: [648],
    expected: 'unavailable',
  },
  {
    name: 'closing reference agrees with the local binding',
    observed: true,
    bound: true,
    linkedIssues: [648],
    expected: 'evidenced',
  },
  {
    name: 'closing reference conflicts with the local binding',
    observed: true,
    bound: true,
    linkedIssues: [649],
    expected: 'conflicting',
  },
])(
  'classifies thread association evidence for $name',
  capabilityTests,
  async ({ observed, linkedIssues, expected, differentUrl = false, bound = false }) => {
    const intent = {
      id: 'job',
      issue: 648,
      issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/648',
      base: 'a'.repeat(40),
      context: '',
      branch: 'factory/648',
      createdAt: 0,
      expectedStage: 'implementation' as const,
    };
    const state: ThreadState = {
      observedAt: 10,
      facts: {
        environmentId: 'env',
        projectId: 'project',
        threads: [
          {
            threadId: 't',
            title: 'Implement #999',
            createdAt: null,
            updatedAt: null,
            status: 'completed',
            branch: null,
            worktree: null,
            pullRequests: [
              {
                repository: 'rafaeltab/wallpaperdb',
                number: 672,
                url: 'https://github.com/rafaeltab/wallpaperdb/pull/672',
              },
            ],
          },
          {
            threadId: 'unbound',
            title: 'Implement #648',
            createdAt: null,
            updatedAt: null,
            status: 'running',
            branch: null,
            worktree: null,
            pullRequests: [],
          },
        ],
      },
    };
    const store = controlledThreads(state);
    const runtime = ManagedRuntime.make(
      ThreadsLive.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(Time, { now: () => Effect.succeed(20) }),
            Layer.succeed(LocalSnapshot, {
              read: () =>
                Effect.succeed({
                  state: {
                    revision: 0,
                    concurrency: 1,
                    allowance: 1,
                    paused: true,
                    admissions: [],
                  },
                  entries: bound
                    ? [{ intent, control: { revision: 0, cancelled: false, claimed: [] } }]
                    : [],
                }),
            }),
            Layer.succeed(ObservationStore, {
              read: () =>
                Effect.succeed({
                  observedAt: 12,
                  jobsObservedAt: 11,
                  jobs: bound
                    ? [
                        {
                          kind: 'job',
                          intent,
                          execution: {
                            kind: 'found',
                            threadId: 't',
                            status: 'completed',
                            branch: 'factory/648',
                            worktree: '/bound',
                            model: 'gpt-6.1-sol',
                          },
                          elapsedMs: 0,
                        },
                      ]
                    : [],
                  facts: {
                    issues: [],
                    pullRequests: observed
                      ? [
                          {
                            number: 672,
                            url: differentUrl
                              ? 'https://github.com/other/wallpaperdb/pull/672'
                              : 'https://github.com/rafaeltab/wallpaperdb/pull/672',
                            state: 'OPEN',
                            head: 'a',
                            headBranch: 'b',
                            base: 'c',
                            baseBranch: 'main',
                            linkedIssues,
                            crossReferencedIssues: [999],
                            review: 'UNKNOWN',
                            ci: 'UNKNOWN',
                            evidenceHead: 'a',
                          },
                        ]
                      : [],
                  },
                }),
              refresh: () => Effect.void,
              jobs: () => Effect.void,
            }),
            Layer.succeed(ThreadStore, store),
            Layer.succeed(ThreadSource, {
              read: () =>
                state.facts ? Effect.succeed(state.facts) : Effect.die('Missing fixture'),
            })
          )
        )
      )
    );
    try {
      const service = await runtime.runPromise(Threads);
      await runtime.runPromise(service.refresh());
      const facts = (await runtime.runPromise(service.snapshot())).facts;
      expect(facts?.threads[0]).toMatchObject({
        branch: bound && expected === 'evidenced' ? 'factory/648' : null,
        worktree: bound && expected === 'evidenced' ? '/bound' : null,
        associationState: expected,
      });
      expect(facts?.threads[0].associations).toEqual([
        ...(bound ? [{ issue: 648, evidence: 'factory-binding', observedAt: 11 }] : []),
        ...(differentUrl ? [] : linkedIssues).map((issue) => ({
          issue,
          evidence: 'github-closing-reference',
          observedAt: 12,
        })),
      ]);
      expect(facts?.threads[1]).toMatchObject({
        associationState: 'absent',
        associations: [],
      });
    } finally {
      await runtime.dispose();
    }
  }
);

it(
  'retains loading data during a slow refresh and reports conflicting durable bindings without changing ownership',
  capabilityTests,
  async () => {
    const intent = {
      id: 'job',
      issue: 648,
      issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/648',
      base: 'a'.repeat(40),
      context: '',
      branch: 'factory/648',
      createdAt: 0,
      expectedStage: 'implementation' as const,
    };
    const execution = {
      kind: 'found' as const,
      threadId: 'thread',
      status: 'running',
      branch: 'factory/648',
      worktree: '/bound',
      model: 'gpt-6.1-sol',
    };
    let entries = [{ intent, control: { revision: 0, cancelled: false, claimed: [] } }];
    let jobs = [{ kind: 'job' as const, intent, execution, elapsedMs: 0 }];
    const store = controlledThreads();
    let now = 100;
    let release: (() => void) | undefined;
    let blocked = false;
    const runtime = ManagedRuntime.make(
      ThreadsLive.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(Time, { now: () => Effect.succeed(now) }),
            Layer.succeed(LocalSnapshot, {
              read: () =>
                Effect.succeed({
                  state: {
                    revision: 0,
                    concurrency: 1,
                    allowance: 1,
                    paused: true,
                    admissions: [],
                  },
                  entries,
                }),
            }),
            Layer.succeed(ObservationStore, {
              read: () => Effect.succeed({ jobs }),
              refresh: () => Effect.void,
              jobs: () => Effect.void,
            }),
            Layer.succeed(ThreadStore, store),
            Layer.succeed(ThreadSource, {
              read: () =>
                Effect.tryPromise({
                  try: async () => {
                    if (blocked)
                      await new Promise<void>((resolve) => {
                        release = resolve;
                      });
                    return {
                      environmentId: 'env',
                      projectId: 'project',
                      threads: [
                        {
                          threadId: 'thread',
                          title: 'title',
                          createdAt: null,
                          updatedAt: null,
                          status: 'running',
                          branch: null,
                          worktree: null,
                          pullRequests: [],
                        },
                      ],
                    };
                  },
                  catch: (cause) => new Unavailable({ operation: 'offline', cause }),
                }),
            })
          )
        )
      )
    );
    try {
      const service = await runtime.runPromise(Threads);
      await runtime.runPromise(service.refresh());
      expect((await Effect.runPromise(store.read())).facts?.threads[0]).toMatchObject({
        branch: 'factory/648',
        worktree: '/bound',
        associationState: 'evidenced',
        associations: [{ issue: 648, evidence: 'factory-binding' }],
      });
      now = 200;
      blocked = true;
      const refreshing = runtime.runPromise(service.refresh());
      await expect.poll(() => !!release).toBe(true);
      expect(await runtime.runPromise(service.snapshot())).toMatchObject({
        state: 'loading',
        observedAt: 100,
      });
      entries = [
        ...entries,
        {
          intent: { ...intent, id: 'other', issue: 649 },
          control: { revision: 0, cancelled: false, claimed: [] },
        },
      ];
      jobs = [
        ...jobs,
        { kind: 'job', intent: { ...intent, id: 'other', issue: 649 }, execution, elapsedMs: 0 },
      ];
      release?.();
      await refreshing;
      expect((await Effect.runPromise(store.read())).facts?.threads[0]).toMatchObject({
        branch: null,
        worktree: null,
        associationState: 'conflicting',
      });
      expect(entries[0]?.intent.id).toBe('job');
      now = 300_000;
      expect(await runtime.runPromise(service.snapshot())).toMatchObject({
        state: 'stale',
        stale: true,
        observedAt: 200,
      });
    } finally {
      release?.();
      await runtime.dispose();
    }
  }
);

describe('Controlled T3 metadata store contract', drivenAdapterUnitTests, () => {
  threadStoreContract('Controlled T3 metadata store', async () => ({
    store: controlledThreads(),
    close: async () => {},
  }));
});
