import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { IssueObservation } from '@wallpaperdb/factory-capabilities/observe';
import {
  drivenAdapterIntegrationTests,
  protocol,
  sendTo,
} from '@wallpaperdb/factory-test-fixtures';
import { Effect, Fiber, Logger } from 'effect';
import { expect, it, vi } from 'vitest';
import { githubPlanning } from '../src/index.js';

const landed = 1000;
const url = (path: string) => `https://github.com/rafaeltab/wallpaperdb/${path}`;

function issue(number: number, overrides: Partial<IssueObservation> = {}): IssueObservation {
  return {
    number,
    url: url(`issues/${number}`),
    title: `Issue ${number}`,
    body: '',
    author: 'rafaeltab',
    open: true,
    candidate: true,
    onProject: true,
    labels: ['ready-for-agent'],
    assignees: [],
    projectStatus: 'Planned',
    projectPriority: null,
    projectSize: null,
    commentCount: 0,
    blockers: [],
    parents: [],
    pullRequests: [],
    ...overrides,
  };
}

const job: Parameters<typeof githubPlanning>[1] = {
  retry: () => Effect.die('Planning must not retry a job'),
  readPublication: () => Effect.succeed(undefined),
  status: () => Effect.succeed({ kind: 'empty' }),
  start: () => Effect.die('Planning must not admit work'),
  resume: () => Effect.die('Planning must not resume a job'),
  cancel: () => Effect.die('Planning must not cancel work'),
};

/** Ready issues, some of them blocked by one landed issue, and git with a recorded network. */
async function withReadyIssues(
  { blocked, unblocked = 0 }: { blocked: number; unblocked?: number },
  work: (scenario: {
    source: ReturnType<typeof githubPlanning>;
    base: string;
    networkCalls: () => string[];
    network: (state: 'working' | 'down' | 'hanging') => Promise<void>;
    hangingProcess: () => Promise<number>;
    advanceMain: () => string;
  }) => Promise<void>
) {
  const host = await protocol({ origin: true });
  const previousPath = process.env.PATH;
  const file = (name: string) => join(host.directory, name);
  const git = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  await writeFile(file('network-state'), 'working');
  await writeFile(
    file('git'),
    `#!/bin/sh
case "$1" in ls-remote|fetch)
  echo "$1" >> '${file('network-calls')}'
  case "$(cat '${file('network-state')}')" in
    down) echo 'Could not resolve host' >&2; exit 128 ;;
    hanging) echo $$ > '${file('hanging-process')}'; exec tail -f /dev/null ;;
  esac ;;
esac
exec '${git}' "$@"
`,
    { mode: 0o700 }
  );
  const numbers = Array.from({ length: blocked + unblocked }, (_, index) => index + 1);
  const facts = {
    defaultBranch: { name: 'main', tip: host.base },
    issues: [
      ...numbers.map((number) => issue(number, { blockers: number <= blocked ? [landed] : [] })),
      issue(landed, { open: false, candidate: false, labels: [] }),
    ],
    pullRequests: [
      {
        number: 2000,
        url: url('pull/2000'),
        state: 'MERGED' as const,
        head: host.base,
        headBranch: 'landed',
        base: host.base,
        baseBranch: 'main',
        linkedIssues: [landed],
        crossReferencedIssues: [],
        review: 'APPROVED' as const,
        ci: 'SUCCESS' as const,
        evidenceHead: host.base,
        landing: { commit: host.base },
      },
    ],
  };
  const source = githubPlanning(
    {
      project: host.repository,
      base: host.base,
      send: sendTo(host.github.github),
      synced: () =>
        Effect.succeed({
          facts,
          published: [],
          ci: { ignored: [], failures: [], managedRebases: [] },
          defaultBranchContains: (commit) => commit === host.base,
        }),
    },
    job
  );
  process.env.PATH = `${host.directory}:${previousPath}`;
  try {
    await work({
      source,
      base: host.base,
      networkCalls: () =>
        existsSync(file('network-calls'))
          ? readFileSync(file('network-calls'), 'utf8').trim().split('\n')
          : [],
      network: async (state) => {
        await rm(file('hanging-process'), { force: true });
        await writeFile(file('network-state'), state);
      },
      hangingProcess: () =>
        vi.waitFor(
          () => {
            const pid = Number(readFileSync(file('hanging-process'), 'utf8'));
            expect(pid).toBeGreaterThan(0);
            return pid;
          },
          { timeout: 10_000 }
        ),
      advanceMain: () => {
        const run = (...args: string[]) =>
          execFileSync(git, ['-C', host.repository, ...args], { encoding: 'utf8' }).trim();
        run(
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.invalid',
          'commit',
          '--allow-empty',
          '-m',
          'later main'
        );
        return run('rev-parse', 'HEAD');
      },
    });
  } finally {
    process.env.PATH = previousPath;
    await host.cleanup();
  }
}

const basesOf = (input: Effect.Success<ReturnType<ReturnType<typeof githubPlanning>['read']>>) =>
  new Set(
    input.issues.flatMap(({ blockers, blockersReady, prerequisite }) =>
      blockers.length ? [blockersReady ? prerequisite?.base : 'blocked'] : []
    )
  );

it('looks up main once for a read with many blocked issues', drivenAdapterIntegrationTests, () =>
  withReadyIssues({ blocked: 12, unblocked: 2 }, async ({ source, base, networkCalls }) => {
    const input = await Effect.runPromise(source.read());
    expect(input.issues).toHaveLength(15);
    expect(basesOf(input)).toEqual(new Set([base]));
    expect(networkCalls()).toEqual(['ls-remote', 'fetch']);
  })
);

it('makes no network call when no issue is blocked', drivenAdapterIntegrationTests, () =>
  withReadyIssues({ blocked: 0, unblocked: 3 }, async ({ source, network, networkCalls }) => {
    await network('down');
    const input = await Effect.runPromise(source.read());
    expect(input.issues.map(({ blockersReady }) => blockersReady)).toEqual([true, true, true]);
    expect(networkCalls()).toEqual([]);
  })
);

it('sees a main that moved since the previous read', drivenAdapterIntegrationTests, () =>
  withReadyIssues({ blocked: 2 }, async ({ source, base, advanceMain }) => {
    expect(basesOf(await Effect.runPromise(source.read()))).toEqual(new Set([base]));
    const moved = advanceMain();
    expect(basesOf(await Effect.runPromise(source.read()))).toEqual(new Set([moved]));
  })
);

it('verifies a selection against main as it is after the read', drivenAdapterIntegrationTests, () =>
  withReadyIssues({ blocked: 1 }, async ({ source, networkCalls, advanceMain }) => {
    await Effect.runPromise(source.read());
    advanceMain();
    const selection = { issue: 1, reason: 'Ready', includeCodeFromIssues: [landed] };
    const action = {
      id: 'implement-1',
      kind: 'implement' as const,
      issue: 1,
      reason: 'Ready',
      dependsOn: [],
      base: { kind: 'main' as const },
    };
    expect(await Effect.runPromise(source.verify(selection, action))).toBeUndefined();
    expect(networkCalls()).toEqual(['ls-remote', 'fetch', 'ls-remote', 'fetch']);
  })
);

it(
  'fails the read, reports one error and looks again on the next read when the lookup fails',
  drivenAdapterIntegrationTests,
  () =>
    withReadyIssues({ blocked: 12 }, async ({ source, base, network, networkCalls }) => {
      const errors: unknown[] = [];
      const logger = Logger.layer([
        Logger.make(({ logLevel, message }) => {
          if (logLevel === 'Error') errors.push(message);
        }),
      ]);
      await network('down');
      await expect(
        Effect.runPromise(source.read().pipe(Effect.provide(logger)))
      ).rejects.toMatchObject({ _tag: 'Unavailable', operation: 'inspect-issue' });
      expect(networkCalls()).toEqual(['ls-remote']);
      expect(errors).toHaveLength(1);

      await network('working');
      expect(basesOf(await Effect.runPromise(source.read()))).toEqual(new Set([base]));
    })
);

it(
  'stops git when the read is cancelled and looks again on the next read',
  drivenAdapterIntegrationTests,
  () =>
    withReadyIssues({ blocked: 12 }, async ({ source, base, network, hangingProcess }) => {
      await network('hanging');
      const read = Effect.runFork(source.read());
      const pid = await hangingProcess();
      await Effect.runPromise(Fiber.interrupt(read));
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow('ESRCH'), {
        timeout: 10_000,
      });

      await network('working');
      expect(basesOf(await Effect.runPromise(source.read()))).toEqual(new Set([base]));
    })
);
