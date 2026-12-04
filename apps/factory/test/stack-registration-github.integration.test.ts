import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { githubIssues } from '../src/adapters/github/index.js';
import { protocol } from './fixtures/setup.js';

const group = (number: number, members: readonly number[]) => ({
  number,
  pull_requests: members.map((number) => ({ number })),
});

async function withPublication(
  options: {
    groups?: readonly ReturnType<typeof group>[];
    failure?: string;
    lose?: 'group';
    advancedTopicHead?: string;
  },
  verify: (fixture: {
    register: () => Promise<'registered' | 'standalone' | 'unregistered' | 'scheduled'>;
    writes: () => Promise<number>;
    hostedGroups: () => Promise<unknown>;
  }) => Promise<void>
) {
  const host = await protocol();
  const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
  process.env.PATH = `${host.directory}:${previous.path}`;
  process.env.FACTORY_FIXTURE = host.configFile;
  try {
    await host.save({
      landing: { pr: 101, head: host.base, merge: host.base },
      join: {
        members: [],
        groups: options.groups ?? [],
        lose: options.lose,
        advancedTopicHead: options.advancedTopicHead,
        stackWriteFailure: options.failure,
        prs: {
          101: { branch: 'parent', base: 'main', head: host.base },
          102: { branch: 'topic', base: 'parent', head: 'a'.repeat(40) },
        },
      },
    });
    const adapter = githubIssues({ project: host.repository, base: host.base, prerequisites: [] });
    const registerStack = adapter.registerStack;
    if (!registerStack) throw new Error('GitHub stack registration is unavailable');
    await verify({
      register: () =>
        Effect.runPromise(
          registerStack({
            parent: { pr: 101, branch: 'parent' },
            topic: { pr: 102, branch: 'topic', head: 'a'.repeat(40) },
          })
        ),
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

it('extends an existing native stack without removing its earlier members', async () => {
  await withPublication({ groups: [group(42, [100, 101])] }, async ({ register, hostedGroups }) => {
    expect(await register()).toBe('registered');
    expect(await hostedGroups()).toEqual([group(42, [100, 101, 102])]);
  });
});

it('accepts a manually registered stack with the correct order', async () => {
  await withPublication(
    { groups: [group(42, [100, 101, 102, 103])] },
    async ({ register, writes }) => {
      expect(await register()).toBe('registered');
      expect(await writes()).toBe(0);
    }
  );
});

it('accepts confirmed membership after a lost response and a later push to the topic', async () => {
  await withPublication(
    { lose: 'group', advancedTopicHead: 'b'.repeat(40) },
    async ({ register, hostedGroups, writes }) => {
      expect(await register()).toBe('registered');
      expect(await hostedGroups()).toEqual([group(900, [101, 102])]);
      expect(await writes()).toBe(1);
    }
  );
});

it('retries a rejected registration while the PRs still form the same stack', async () => {
  await withPublication({ failure: 'once' }, async ({ register, hostedGroups, writes }) => {
    expect(await register()).toBe('registered');
    expect(await hostedGroups()).toEqual([group(900, [101, 102])]);
    expect(await writes()).toBe(2);
  });
});

it('accepts a standalone topic that GitHub rebased onto main when the parent landed', async () => {
  await withPublication({ failure: 'land-parent' }, async ({ register, writes }) => {
    expect(await register()).toBe('standalone');
    expect(await writes()).toBe(1);
  });
});

it('accepts the newer topic membership when another writer appends it during reconciliation', async () => {
  await withPublication(
    { groups: [group(42, [100, 101])], failure: 'concurrent-append' },
    async ({ register, hostedGroups, writes }) => {
      expect(await register()).toBe('registered');
      expect(await writes()).toBe(1);
      expect(await hostedGroups()).toEqual([group(42, [100, 101, 102])]);
    }
  );
});

it('stops trying when the topic is retargeted and its parent is still open', async () => {
  await withPublication({ failure: 'retarget-topic' }, async ({ register, writes }) => {
    expect(await register()).toBe('unregistered');
    expect(await writes()).toBe(1);
  });
});

it('reports a registration failure after the retry is rejected', async () => {
  await withPublication({ failure: 'always' }, async ({ register, hostedGroups, writes }) => {
    await expect(register()).rejects.toMatchObject({ operation: 'register-native-stack' });
    expect(await hostedGroups()).toEqual([]);
    expect(await writes()).toBe(2);
  });
});
