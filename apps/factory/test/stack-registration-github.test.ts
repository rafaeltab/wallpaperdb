import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Deferred, Effect, Fiber } from 'effect';
import { expect, it } from 'vitest';
import { githubIssues, scheduledStackRegistrations } from '../src/adapters/github/index.js';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures';

const group = (number: number, members: readonly number[]) => ({
  number,
  pull_requests: members.map((number) => ({ number })),
});
type Registration = ReturnType<typeof scheduledStackRegistrations>;
type Publication = Parameters<Registration['schedule']>[0];

async function withPublication(
  options: {
    groups?: readonly ReturnType<typeof group>[];
    failure?: string;
    lose?: 'group';
    advancedTopicHead?: string;
    nativeParent?: boolean;
  },
  verify: (fixture: {
    register: (
      publication?: Publication
    ) => Promise<'registered' | 'standalone' | 'unregistered' | 'scheduled'>;
    writes: () => Promise<number>;
    hostedGroups: () => Promise<unknown>;
    publication: Publication;
    readGitHub: Awaited<ReturnType<typeof protocol>>['readGitHub'];
  }) => Promise<void>
) {
  const host = await protocol();
  const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
  process.env.PATH = `${host.directory}:${previous.path}`;
  process.env.FACTORY_FIXTURE = host.configFile;
  try {
    await host.save({
      landing: {
        pr: 101,
        head: host.base,
        merge: host.base,
        ...(options.nativeParent && { base: 'bottom', mergedAt: '2026-12-03T12:46:08Z' }),
      },
      ...(options.nativeParent && {
        nativeLandingStacks: [
          {
            number: 42,
            base: { ref: 'main' },
            pull_requests: [
              {
                number: 100,
                state: 'closed',
                merged_at: '2026-12-03T12:46:06Z',
                head: { sha: host.base },
              },
              {
                number: 101,
                state: 'closed',
                merged_at: '2026-12-03T12:46:08Z',
                head: { sha: host.base },
              },
            ],
          },
        ],
      }),
      join: {
        members: [],
        groups: options.groups ?? [],
        lose: options.lose,
        advancedTopicHead: options.advancedTopicHead,
        stackWriteFailure: options.failure,
        prs: {
          101: {
            branch: 'parent',
            base: options.nativeParent ? 'bottom' : 'main',
            head: host.base,
          },
          102: { branch: 'topic', base: 'parent', head: 'a'.repeat(40) },
        },
      },
    });
    const adapter = githubIssues({ project: host.repository, base: host.base, prerequisites: [] });
    const registerStack = adapter.registerStack;
    if (!registerStack) throw new Error('GitHub stack registration is unavailable');
    const publication = {
      parent: { pr: 101, branch: 'parent' },
      topic: { pr: 102, branch: 'topic', head: 'a'.repeat(40) },
    };
    await verify({
      publication,
      readGitHub: host.readGitHub,
      register: (expected = publication) => Effect.runPromise(registerStack(expected)),
      writes: async () =>
        (await host.calls()).filter(
          ({ binary, args }: { binary: string; args: string[] }) =>
            binary === 'gh' &&
            args.includes('POST') &&
            args.some((arg) => arg.startsWith('repos/rafaeltab/wallpaperdb/stacks'))
        ).length,
      hostedGroups: async () =>
        JSON.parse(await readFile(join(host.directory, 'join-live.json'), 'utf8')).groups,
    });
  } finally {
    process.env.PATH = previous.path;
    if (previous.fixture === undefined) delete process.env.FACTORY_FIXTURE;
    else process.env.FACTORY_FIXTURE = previous.fixture;
    await host.cleanup();
  }
}

it(
  'drains active registration when the write settles during shutdown',
  drivenAdapterIntegrationTests,
  async () => {
    await withPublication({}, async ({ publication, readGitHub, hostedGroups }) => {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const entered = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            const scope = yield* Effect.scope;
            const registrations = scheduledStackRegistrations(async (args, signal) => {
              if (args.includes('POST')) {
                await Effect.runPromise(Deferred.succeed(entered, undefined));
                await Effect.runPromise(Deferred.await(release), { signal });
              }
              return readGitHub(args, signal);
            }, scope);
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
      expect(await hostedGroups()).toEqual([group(900, [101, 102])]);
    });
  }
);

it(
  'extends an existing native stack without removing its earlier members',
  drivenAdapterIntegrationTests,
  async () => {
    await withPublication(
      { groups: [group(42, [100, 101])] },
      async ({ register, hostedGroups }) => {
        expect(await register()).toBe('registered');
        expect(await hostedGroups()).toEqual([group(42, [100, 101, 102])]);
      }
    );
  }
);

it(
  'accepts a manually registered stack with the correct order',
  drivenAdapterIntegrationTests,
  async () => {
    await withPublication(
      { groups: [group(42, [100, 101, 102, 103])] },
      async ({ register, writes }) => {
        expect(await register()).toBe('registered');
        expect(await writes()).toBe(0);
      }
    );
  }
);

it(
  'leaves a stack alone when another PR separates the parent and topic',
  drivenAdapterIntegrationTests,
  async () => {
    await withPublication(
      { groups: [group(42, [101, 103, 102])] },
      async ({ register, writes }) => {
        expect(await register()).toBe('unregistered');
        expect(await writes()).toBe(0);
      }
    );
  }
);

it.each([
  { reason: 'the parent has a higher member', groups: [group(42, [101, 103])] },
  {
    reason: 'the parent belongs to multiple stacks',
    groups: [group(42, [100, 101]), group(43, [99, 101])],
  },
])('does not append when $reason', drivenAdapterIntegrationTests, async ({ groups }) => {
  await withPublication({ groups }, async ({ register, writes }) => {
    expect(await register()).toBe('unregistered');
    expect(await writes()).toBe(0);
  });
});

it(
  'rejects adjacent membership when the topic branch differs from the publication',
  drivenAdapterIntegrationTests,
  async () => {
    await withPublication(
      { groups: [group(42, [101, 102])] },
      async ({ register, publication, writes }) => {
        const expected = { ...publication, topic: { ...publication.topic, branch: 'other-topic' } };
        expect(await register(expected)).toBe('unregistered');
        expect(await writes()).toBe(0);
      }
    );
  }
);

it(
  'accepts confirmed membership after a lost response and a later push to the topic',
  drivenAdapterIntegrationTests,
  async () => {
    await withPublication(
      { lose: 'group', advancedTopicHead: 'b'.repeat(40) },
      async ({ register, hostedGroups, writes }) => {
        expect(await register()).toBe('registered');
        expect(await hostedGroups()).toEqual([group(900, [101, 102])]);
        expect(await writes()).toBe(1);
      }
    );
  }
);

it(
  'does not create a stack when the topic has moved since publication',
  drivenAdapterIntegrationTests,
  async () => {
    await withPublication({}, async ({ register, publication, writes }) => {
      const expected = { ...publication, topic: { ...publication.topic, head: 'b'.repeat(40) } };
      expect(await register(expected)).toBe('unregistered');
      expect(await writes()).toBe(0);
    });
  }
);

it(
  'retries a rejected registration while the PRs still form the same stack',
  drivenAdapterIntegrationTests,
  async () => {
    await withPublication({ failure: 'once' }, async ({ register, hostedGroups, writes }) => {
      expect(await register()).toBe('registered');
      expect(await hostedGroups()).toEqual([group(900, [101, 102])]);
      expect(await writes()).toBe(2);
    });
  }
);

it.each([false, true])(
  'accepts a standalone topic retargeted to main when the parent landed (native non-bottom: %s)',
  drivenAdapterIntegrationTests,
  async (nativeParent) => {
    await withPublication(
      { failure: 'land-parent', nativeParent },
      async ({ register, writes }) => {
        expect(await register()).toBe('standalone');
        expect(await writes()).toBe(1);
      }
    );
  }
);

it(
  'accepts the newer topic membership when another writer appends it during reconciliation',
  drivenAdapterIntegrationTests,
  async () => {
    await withPublication(
      { groups: [group(42, [100, 101])], failure: 'concurrent-append' },
      async ({ register, hostedGroups, writes }) => {
        expect(await register()).toBe('registered');
        expect(await writes()).toBe(1);
        expect(await hostedGroups()).toEqual([group(42, [100, 101, 102])]);
      }
    );
  }
);

it(
  'stops trying when the topic is retargeted and its parent is still open',
  drivenAdapterIntegrationTests,
  async () => {
    await withPublication({ failure: 'retarget-topic' }, async ({ register, writes }) => {
      expect(await register()).toBe('unregistered');
      expect(await writes()).toBe(1);
    });
  }
);

it(
  'reports a registration failure after the retry is rejected',
  drivenAdapterIntegrationTests,
  async () => {
    await withPublication({ failure: 'always' }, async ({ register, hostedGroups, writes }) => {
      await expect(register()).rejects.toMatchObject({ operation: 'register-native-stack' });
      expect(await hostedGroups()).toEqual([]);
      expect(await writes()).toBe(2);
    });
  }
);
