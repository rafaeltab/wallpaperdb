import {
  drivenAdapterIntegrationTests,
  receivedWrites,
  sendTo,
} from '@wallpaperdb/factory-test-fixtures';
import type { GitHub } from '@wallpaperdb/github-sdk';
import {
  type GitHubTester,
  httpDriver,
  type RecordedHttpRequest,
  type ScriptedFailure,
} from '@wallpaperdb/github-tester';
import { Deferred, Effect, Fiber } from 'effect';
import { expect, it } from 'vitest';
import { scheduledStackRegistrations, stackRegistration } from '../src/index.js';
import { withSimulatedGitHub } from './fixtures/github-reads.js';
import { losingFirstWrite, lostAnswers, undecodableAnswer } from './fixtures/github-writes.js';

const sha = (char: string) => char.repeat(40);
const publication = {
  parent: { pr: 101, branch: 'parent' },
  topic: { pr: 102, branch: 'topic', head: sha('a') },
};
const stacksPath = '/repos/rafaeltab/wallpaperdb/stacks';
const creation = { method: 'POST', path: stacksPath, body: { pull_requests: [101, 102] } };
const extension = {
  method: 'POST',
  path: `${stacksPath}/42/add`,
  body: { pull_requests: [102] },
};
const isWrite = ({ method, path }: RecordedHttpRequest) =>
  method === 'POST' && path.startsWith(stacksPath);

type Stacks = Readonly<Record<number, readonly number[]>>;

interface Fixture {
  readonly github: GitHubTester;
  readonly send: ReturnType<typeof sendTo>;
  readonly register: (
    expected?: typeof publication
  ) => Promise<'registered' | 'standalone' | 'unregistered'>;
  readonly stacksOf: (pullRequest: number) => Promise<readonly (readonly [number, number[]])[]>;
}

async function withPublication(
  options: {
    readonly stacks?: Stacks;
    readonly before?: (
      request: RecordedHttpRequest,
      github: GitHubTester,
      gone: AbortSignal
    ) => Promise<void> | void;
    readonly reached?: (github: GitHub) => GitHub;
  },
  verify: (fixture: Fixture) => Promise<void>
) {
  const { stacks = {}, before, reached = (github) => github } = options;
  const onBottom = Object.values(stacks).some((members) => members.includes(100));
  let simulated: GitHubTester | undefined;
  await withSimulatedGitHub(
    '2026-12-01T00:00:00Z',
    async (github) => {
      simulated = github;
      const open = (number: number, headRefName: string, baseRefName: string, head: string) =>
        github.createPullRequest({ number, headRefName, baseRefName, headRefOid: sha(head) });
      open(99, 'another-bottom', 'main', '9');
      open(100, 'bottom', 'main', '8');
      open(101, 'parent', onBottom ? 'bottom' : 'main', 'c');
      open(102, 'topic', 'parent', 'a');
      open(103, 'above', 'topic', 'd');
      for (const [number, members] of Object.entries(stacks))
        github.createStack(members, { number: Number(number) });
      const send = sendTo(reached(github.github));
      const registration = stackRegistration(send);
      await verify({
        github,
        send,
        register: (expected = publication) => Effect.runPromise(registration(expected)),
        stacksOf: async (pullRequest) => {
          const read = await github.github.readPullRequestStacks(pullRequest);
          if (!read.ok) throw new Error('The simulated stacks could not be read');
          return read.value.map(({ number, pull_requests }) => [
            number,
            pull_requests.map((member) => member.number),
          ]);
        },
      });
    },
    httpDriver({
      beforeAnswer: async (request, gone) => {
        if (simulated) await before?.(request, simulated, gone);
      },
    })
  );
}

function onFirstWrite(change: (github: GitHubTester) => void) {
  let written = false;
  return (request: RecordedHttpRequest, github: GitHubTester) => {
    if (written || !isWrite(request)) return;
    written = true;
    change(github);
  };
}

const operations = (github: GitHubTester) => github.requests().map(({ operation }) => operation);
const observation = [
  'readPullRequestStacks',
  'readPullRequestStacks',
  'selectIssuesAndPullRequests',
];

it(
  'drains active registration when the write settles during shutdown',
  drivenAdapterIntegrationTests,
  async () => {
    const entered = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    const before = async (request: RecordedHttpRequest, _: GitHubTester, gone: AbortSignal) => {
      if (!isWrite(request)) return;
      await Effect.runPromise(Deferred.succeed(entered, undefined));
      await Effect.runPromise(Deferred.await(release), { signal: gone });
    };
    await withPublication({ before }, async ({ github, send, stacksOf }) => {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const registrations = scheduledStackRegistrations(send, yield* Effect.scope);
            expect(yield* registrations.schedule(publication)).toBe('scheduled');
            yield* Deferred.await(entered);
            const draining = yield* Effect.forkChild(registrations.drain, {
              startImmediately: true,
            });
            expect(draining.pollUnsafe()).toBeUndefined();
            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(draining);
          })
        )
      );
      expect(await stacksOf(102)).toEqual([[expect.any(Number), [101, 102]]]);
      expect(receivedWrites(github)).toEqual([creation]);
    });
  }
);

it(
  'creates a stack and confirms it with a second observation',
  drivenAdapterIntegrationTests,
  async () => {
    await withPublication({}, async ({ github, register, stacksOf }) => {
      expect(await register()).toBe('registered');
      expect(operations(github)).toEqual([...observation, 'createStack', ...observation]);
      expect(receivedWrites(github)).toEqual([creation]);
      expect(await stacksOf(102)).toEqual([[expect.any(Number), [101, 102]]]);
    });
  }
);

it(
  'extends an existing native stack without removing its earlier members',
  drivenAdapterIntegrationTests,
  async () => {
    await withPublication(
      { stacks: { 42: [100, 101] } },
      async ({ github, register, stacksOf }) => {
        expect(await register()).toBe('registered');
        expect(receivedWrites(github)).toEqual([extension]);
        expect(await stacksOf(102)).toEqual([[42, [100, 101, 102]]]);
      }
    );
  }
);

it.each<{ name: string; stacks: Stacks; expected: typeof publication; result: string }>([
  {
    name: 'accepts a manually registered stack with the correct order',
    stacks: { 42: [100, 101, 102, 103] },
    expected: publication,
    result: 'registered',
  },
  {
    name: 'leaves a stack alone when another PR separates the parent and topic',
    stacks: { 42: [101, 103, 102] },
    expected: publication,
    result: 'unregistered',
  },
  {
    name: 'does not append when the parent has a higher member',
    stacks: { 42: [101, 103] },
    expected: publication,
    result: 'unregistered',
  },
  {
    name: 'does not append when the parent belongs to multiple stacks',
    stacks: { 42: [100, 101], 43: [99, 101] },
    expected: publication,
    result: 'unregistered',
  },
  {
    name: 'rejects adjacent membership when the topic branch differs from the publication',
    stacks: { 42: [101, 102] },
    expected: { ...publication, topic: { ...publication.topic, branch: 'other-topic' } },
    result: 'unregistered',
  },
  {
    name: 'does not create a stack when the topic has moved since publication',
    stacks: {},
    expected: { ...publication, topic: { ...publication.topic, head: sha('b') } },
    result: 'unregistered',
  },
])('$name', drivenAdapterIntegrationTests, async ({ stacks, expected, result }) => {
  await withPublication({ stacks }, async ({ github, register }) => {
    expect(await register(expected)).toBe(result);
    expect(receivedWrites(github)).toEqual([]);
  });
});

it(
  'accepts confirmed membership after a lost response and a later push to the topic',
  drivenAdapterIntegrationTests,
  async () => {
    const [lost] = lostAnswers;
    const before = (request: RecordedHttpRequest, github: GitHubTester) => {
      if (request.path === '/graphql' && operations(github).includes('createStack'))
        github.forceMoveBranch('topic', sha('b'));
    };
    await withPublication(
      { before, reached: (github) => losingFirstWrite(github, lost) },
      async ({ github, register, stacksOf }) => {
        expect(await register()).toBe('registered');
        expect(receivedWrites(github)).toEqual([creation]);
        expect(await stacksOf(102)).toEqual([[expect.any(Number), [101, 102]]]);
      }
    );
  }
);

it.each(
  [...lostAnswers, undecodableAnswer].flatMap((failure) => [
    { failure, kind: failure.kind, stacks: {}, write: creation, members: [101, 102] },
    {
      failure,
      kind: failure.kind,
      stacks: { 42: [100, 101] },
      write: extension,
      members: [100, 101, 102],
    },
  ])
)(
  'rereads instead of repeating an applied write to $write.path answered with $kind',
  drivenAdapterIntegrationTests,
  async ({ failure, stacks, write, members }) => {
    await withPublication(
      { stacks, reached: (github) => losingFirstWrite(github, failure) },
      async ({ github, register, stacksOf }) => {
        expect(await register()).toBe('registered');
        expect(receivedWrites(github)).toEqual([write]);
        expect(await stacksOf(102)).toEqual([[expect.any(Number), members]]);
      }
    );
  }
);

const refusals: readonly ScriptedFailure[] = [
  { kind: 'state-changed' },
  { kind: 'http-status', status: 422 },
  { kind: 'http-status', status: 404 },
  { kind: 'http-status', status: 502 },
  { kind: 'secondary-rate-limit', retryAfterSeconds: 5 },
  { kind: 'unavailable' },
];

it.each(
  refusals.flatMap((failure) => [
    { failure, operation: 'createStack' as const, stacks: {}, write: creation },
    {
      failure,
      operation: 'addPullRequestsToStack' as const,
      stacks: { 42: [100, 101] },
      write: extension,
    },
  ])
)(
  'retries $operation once after $failure while the PRs still form the same stack',
  drivenAdapterIntegrationTests,
  async ({ failure, operation, stacks, write }) => {
    await withPublication({ stacks }, async ({ github, register }) => {
      github.failNextRequest(failure, { operation });
      expect(await register()).toBe('registered');
      expect(operations(github)).toEqual([
        ...observation,
        operation,
        ...observation,
        operation,
        ...observation,
      ]);
      expect(receivedWrites(github)).toEqual([write, write]);
    });
  }
);

it(
  'reports a registration failure after the retry is rejected',
  drivenAdapterIntegrationTests,
  async () => {
    await withPublication({}, async ({ github, register, stacksOf }) => {
      github.failNextRequest(
        { kind: 'state-changed' },
        { operation: 'createStack', times: Number.POSITIVE_INFINITY }
      );
      await expect(register()).rejects.toMatchObject({ operation: 'register-native-stack' });
      expect(await stacksOf(101)).toEqual([]);
      expect(receivedWrites(github)).toEqual([creation, creation]);
    });
  }
);

it.each<{ name: string; stacks: Stacks; write: typeof creation }>([
  { name: 'alone', stacks: {}, write: creation },
  { name: 'above the bottom of a native stack', stacks: { 42: [100, 101] }, write: extension },
])(
  'accepts a standalone topic retargeted to main when the parent landed $name',
  drivenAdapterIntegrationTests,
  async ({ stacks, write }) => {
    const before = onFirstWrite((github) => {
      if (write === extension) github.mergePullRequest(100);
      github.advanceTime(2000);
      github.mergePullRequest(101);
      github.updatePullRequest(102, { baseRefName: 'main', headRefOid: sha('b') });
    });
    await withPublication({ stacks, before }, async ({ github, register }) => {
      expect(await register()).toBe('standalone');
      expect(receivedWrites(github)).toEqual([write]);
    });
  }
);

it(
  'accepts the newer topic membership when another writer appends it during reconciliation',
  drivenAdapterIntegrationTests,
  async () => {
    let refused = false;
    const before = (request: RecordedHttpRequest, github: GitHubTester) => {
      if (isWrite(request)) refused = true;
      else if (refused && request.path.includes('pull_request=102')) {
        refused = false;
        github.addToStack(42, [102]);
      }
    };
    await withPublication(
      { stacks: { 42: [100, 101] }, before },
      async ({ github, register, stacksOf }) => {
        github.failNextRequest({ kind: 'state-changed' }, { operation: 'addPullRequestsToStack' });
        expect(await register()).toBe('registered');
        expect(receivedWrites(github)).toEqual([extension]);
        expect(await stacksOf(102)).toEqual([[42, [100, 101, 102]]]);
      }
    );
  }
);

it(
  'stops trying when the topic is retargeted and its parent is still open',
  drivenAdapterIntegrationTests,
  async () => {
    const before = onFirstWrite((github) => github.updatePullRequest(102, { baseRefName: 'main' }));
    await withPublication({ before }, async ({ github, register }) => {
      expect(await register()).toBe('unregistered');
      expect(receivedWrites(github)).toEqual([creation]);
    });
  }
);
