import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { initializeState } from '@wallpaperdb/factory-platform';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures/tags';
import {
  fileMcpAuthorization,
  t3CiRepair,
  T3RuntimeUnavailable,
  type T3Observations,
} from '../src/index.js';

interface FakeThread {
  threadId: string;
  title: string;
  branch: string | null;
  status: string;
  projectId: string;
  worktreePath: string | null;
  latestRunId: string | null;
}

function fakeObservations(state: {
  ready: boolean;
  threads: FakeThread[];
  inactive: 'idle' | 'busy';
}): T3Observations & { released: string[] } {
  const released: string[] = [];
  return {
    released,
    inventoryReady: () => state.ready,
    retain: () => undefined,
    retainIdentity: () => undefined,
    releaseIdentity: (title: string) => {
      released.push(title);
    },
    retainJob: () => undefined,
    list: () =>
      state.threads.map((thread) => ({
        threadId: thread.threadId,
        title: thread.title,
        status: thread.status,
      })),
    show: (threadId: string) => {
      const thread = state.threads.find((item) => item.threadId === threadId);
      if (!thread) throw new Error(`Unknown thread ${threadId}`);
      return { thread, messages: [], runs: [] };
    },
    inactive: () => state.inactive,
    activity: () => ({ items: [] }),
    close: async () => undefined,
  } as unknown as T3Observations & { released: string[] };
}

function initRepo(dir: string) {
  const git = (args: string[]) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  git(['init', '--initial-branch=main']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'user.email', 'test@example.invalid']);
  git(['commit', '--allow-empty', '-m', 'base']);
  return { git, base: git(['rev-parse', 'HEAD']) };
}

it(
  'launches, tracks, verifies head ownership, and stops a CI repair worker',
  drivenAdapterIntegrationTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-ci-repair-'));
    try {
      initializeState(directory);
      const project = join(directory, 'repo');
      const worktree = join(directory, 'worktree');
      execFileSync('mkdir', ['-p', project, worktree]);
      const { base } = initRepo(project);
      const wt = initRepo(worktree);
      wt.git(['commit', '--allow-empty', '-m', 'fix']);
      const fixHead = wt.git(['rev-parse', 'HEAD']);

      await writeFile(join(directory, 'auth'), 'Bearer controlled', { mode: 0o600 });
      const binary = join(directory, 't3');
      const launches: { title: string; branch: string; message: string }[] = [];
      await writeFile(
        binary,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
if (args[0] === 'thread' && args[1] === 'start') {
  require('node:fs').appendFileSync(
    ${JSON.stringify(join(directory, 'launches.ndjson'))},
    JSON.stringify({ title: flag('--title'), branch: flag('--branch'), message: flag('--message') }) + '\\n'
  );
  console.log(JSON.stringify({ threadId: 'repair-thread' }));
  process.exit(0);
}
process.exit(2);
`
      );
      await chmod(binary, 0o700);

      const obsState = {
        ready: false,
        threads: [] as FakeThread[],
        inactive: 'busy' as 'idle' | 'busy',
      };
      const observations = fakeObservations(obsState);
      const worker = t3CiRepair({
        binary,
        project,
        projectId: 'project-id',
        mcpEndpoint: 'http://127.0.0.1:1/mcp',
        mcpAuthorization: fileMcpAuthorization(join(directory, 'auth')),
        directory: join(directory, 'ci-repair'),
        trustedBase: base,
        observations,
        readExecution: async () => undefined,
        ignoredChecks: Effect.succeed(['ignored-check']),
        policyUrl: () => 'https://example.invalid/ci-policy',
      });
      const action = {
        id: 'repair-1',
        kind: 'ci-repair' as const,
        pr: 42,
        head: base,
        reason: 'ci failed',
        dependsOn: ['rebase-1'] as const,
      };
      const comparison = {
        pr: 42,
        url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
        branch: 'feat/42',
        head: base,
        previousHead: base,
        previousTarget: 'main',
        target: 'main',
        onto: base,
        previousChecks: [],
      };

      // Unclaimed worker does not own any head.
      expect(await Effect.runPromise(worker.ownsHead(action, comparison, fixHead))).toBe('foreign');

      // Parks when inventory is not ready.
      expect(
        await Effect.runPromise(
          worker.run(action, comparison, {
            allowLaunch: true,
            trustedHead: false,
            failingChecks: ['ci/test'],
            authorizeLaunch: () => Effect.succeed(true),
          })
        )
      ).toBe('parked');

      obsState.ready = true;
      // Parks when all failing checks are ignored or launch authorization declines.
      expect(
        await Effect.runPromise(
          worker.run(action, comparison, {
            allowLaunch: true,
            trustedHead: true,
            failingChecks: ['ignored-check'],
            authorizeLaunch: () => Effect.succeed(true),
          })
        )
      ).toBe('parked');
      expect(
        await Effect.runPromise(
          worker.run(action, comparison, {
            allowLaunch: true,
            trustedHead: true,
            failingChecks: ['ci/test'],
            authorizeLaunch: () => Effect.succeed(false),
          })
        )
      ).toBe('parked');

      // Launches and returns pending.
      expect(
        await Effect.runPromise(
          worker.run(action, comparison, {
            allowLaunch: true,
            trustedHead: false,
            failingChecks: ['ci/test', 'ignored-check'],
            authorizeLaunch: () => Effect.succeed(true),
          })
        )
      ).toBe('pending');

      const rawLaunches = execFileSync('cat', [join(directory, 'launches.ndjson')], {
        encoding: 'utf8',
      })
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      launches.push(...rawLaunches);
      expect(launches).toHaveLength(1);
      const { title, branch } = launches[0];

      // Before the thread appears in observations, ownsHead returns pending.
      expect(await Effect.runPromise(worker.ownsHead(action, comparison, fixHead))).toBe('pending');

      // Duplicate threads are treated as uncertain -> ownsHead stays pending.
      obsState.threads = [
        {
          threadId: 't1',
          title,
          branch,
          status: 'running',
          projectId: 'project-id',
          worktreePath: worktree,
          latestRunId: 'r1',
        },
        {
          threadId: 't2',
          title,
          branch,
          status: 'running',
          projectId: 'project-id',
          worktreePath: worktree,
          latestRunId: 'r2',
        },
      ];
      expect(await Effect.runPromise(worker.ownsHead(action, comparison, fixHead))).toBe('pending');

      // Single owned thread with worker branch pointing at fixHead verifies ownership.
      wt.git(['branch', branch, fixHead]);
      obsState.threads = [obsState.threads[0]];
      expect(await Effect.runPromise(worker.ownsHead(action, comparison, fixHead))).toBe(
        'verified'
      );

      // Unrelated commit while busy is pending, and foreign once idle.
      wt.git(['checkout', '-b', 'unrelated', wt.base]);
      wt.git(['commit', '--allow-empty', '-m', 'other']);
      const foreignHead = wt.git(['rev-parse', 'HEAD']);
      expect(await Effect.runPromise(worker.ownsHead(action, comparison, foreignHead))).toBe(
        'pending'
      );
      obsState.threads[0].status = 'completed';
      obsState.inactive = 'idle';
      expect(await Effect.runPromise(worker.ownsHead(action, comparison, foreignHead))).toBe(
        'foreign'
      );

      // Run sees the idle owned worker and reports stopped with attempted checks.
      expect(
        await Effect.runPromise(
          worker.run(action, comparison, {
            allowLaunch: true,
            trustedHead: false,
            failingChecks: ['ci/test'],
            authorizeLaunch: () => Effect.succeed(true),
          })
        )
      ).toEqual({ kind: 'stopped', attemptedChecks: ['ci/test'] });

      await Effect.runPromise(worker.release(action, comparison));
      expect(observations.released).toEqual([title]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it(
  'records spawn failure when T3 explicitly rejects a CI repair launch',
  drivenAdapterIntegrationTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-ci-repair-reject-'));
    try {
      initializeState(directory);
      await writeFile(join(directory, 'auth'), 'Bearer controlled', { mode: 0o600 });
      const binary = join(directory, 't3');
      await writeFile(
        binary,
        `#!/usr/bin/env node
console.error('JSON-RPC error -32602: Invalid params');
process.exit(1);
`
      );
      await chmod(binary, 0o700);

      const observations = fakeObservations({ ready: true, threads: [], inactive: 'idle' });
      const worker = t3CiRepair({
        binary: join(directory, 'missing-t3'),
        project: directory,
        projectId: 'project-id',
        mcpEndpoint: 'http://127.0.0.1:1/mcp',
        mcpAuthorization: fileMcpAuthorization(join(directory, 'auth')),
        directory: join(directory, 'ci-repair'),
        trustedBase: 'a'.repeat(40),
        observations,
        readExecution: async () => undefined,
        ignoredChecks: Effect.succeed([]),
        policyUrl: () => undefined,
      });
      const action = {
        id: 'repair-reject',
        kind: 'ci-repair' as const,
        pr: 99,
        head: 'a'.repeat(40),
        reason: 'ci failed',
        dependsOn: ['rebase-1'] as const,
      };
      const comparison = {
        pr: 99,
        url: 'https://github.com/rafaeltab/wallpaperdb/pull/99',
        branch: 'feat/99',
        head: 'a'.repeat(40),
        previousHead: 'a'.repeat(40),
        previousTarget: 'main',
        target: 'main',
        onto: 'a'.repeat(40),
        previousChecks: [],
      };

      const first = await Effect.runPromise(
        worker.run(action, comparison, {
          allowLaunch: true,
          trustedHead: true,
          failingChecks: ['ci/lint'],
          authorizeLaunch: () => Effect.succeed(true),
        })
      );
      expect(first).toEqual({ kind: 'stopped', attemptedChecks: ['ci/lint'] });

      // Subsequent observation sees persisted spawnFailed record.
      expect(
        await Effect.runPromise(
          worker.run(action, comparison, {
            allowLaunch: true,
            trustedHead: true,
            failingChecks: [],
            authorizeLaunch: () => Effect.succeed(true),
          })
        )
      ).toBe('parked');

      // Runtime unavailability during preparation parks cleanly without crashing.
      const unavailableWorker = t3CiRepair({
        binary: () => Promise.reject(new T3RuntimeUnavailable('state-missing', '/missing')),
        project: directory,
        projectId: 'project-id',
        mcpEndpoint: 'http://127.0.0.1:1/mcp',
        mcpAuthorization: fileMcpAuthorization(join(directory, 'auth')),
        directory: join(directory, 'ci-repair-unavail'),
        trustedBase: 'a'.repeat(40),
        observations,
        readExecution: async () => undefined,
        ignoredChecks: Effect.succeed([]),
        policyUrl: () => undefined,
      });
      expect(
        await Effect.runPromise(
          unavailableWorker.run(
            {
              id: 'repair-unavail',
              kind: 'ci-repair',
              pr: 100,
              head: 'a'.repeat(40),
              reason: 'ci failed',
              dependsOn: ['rebase-unavail'],
            },
            comparison,
            {
              allowLaunch: true,
              trustedHead: true,
              failingChecks: ['ci/lint'],
              authorizeLaunch: () => Effect.succeed(true),
            }
          )
        )
      ).toEqual({ kind: 'stopped', attemptedChecks: ['ci/lint'] });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);
