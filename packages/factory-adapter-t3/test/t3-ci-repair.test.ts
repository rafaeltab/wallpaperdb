import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { initializeState, readRecord, type Executable } from '@wallpaperdb/factory-platform';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures/tags';
import {
  fileMcpAuthorization,
  t3CiRepair,
  T3RuntimeUnavailable,
  type T3Observations,
} from '../src/index.js';
import { argumentsRefusedStderr } from './fixtures/t3-cli-stderr.js';

interface FakeThread {
  threadId: string;
  title: string;
  branch: string | null;
  status: string;
  projectId: string;
  worktreePath: string | null;
  latestRunId: string | null;
}

interface ObsState {
  ready: boolean;
  threads: FakeThread[];
  inactive: 'idle' | 'busy';
}

function fakeObservations(state: ObsState): T3Observations & { released: string[] } {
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

function repairOwnerDirectory(
  repairRoot: string,
  action: { id: string },
  comparison: { url: string; branch: string; target: string }
) {
  const key = createHash('sha256')
    .update(JSON.stringify([action.id, comparison.url, comparison.branch, comparison.target]))
    .digest('hex');
  return join(repairRoot, key);
}

async function setupCiRepairFixture(options?: {
  ready?: boolean;
  inactive?: 'idle' | 'busy';
  binary?: Executable;
  binaryScript?: (launchesPath: string) => string;
  ignoredChecks?: readonly string[];
  policyUrl?: string;
  readExecution?: () => Promise<undefined>;
}) {
  const directory = await mkdtemp(join(tmpdir(), 'factory-ci-repair-'));
  initializeState(directory);
  const project = join(directory, 'repo');
  const worktree = join(directory, 'worktree');
  await mkdir(project, { recursive: true });
  await mkdir(worktree, { recursive: true });
  const { base } = initRepo(project);
  const wt = initRepo(worktree);
  wt.git(['commit', '--allow-empty', '-m', 'fix']);
  const fixHead = wt.git(['rev-parse', 'HEAD']);

  await writeFile(join(directory, 'auth'), 'Bearer controlled', { mode: 0o600 });
  const launchesPath = join(directory, 'launches.ndjson');
  const defaultBinary = join(directory, 't3');
  const script =
    options?.binaryScript?.(launchesPath) ??
    `#!/usr/bin/env node
const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
if (args[0] === 'thread' && args[1] === 'start') {
  require('node:fs').appendFileSync(
    ${JSON.stringify(launchesPath)},
    JSON.stringify({ title: flag('--title'), branch: flag('--branch'), message: flag('--message') }) + '\\n'
  );
  console.log(JSON.stringify({ threadId: 'repair-thread' }));
  process.exit(0);
}
process.exit(2);
`;
  await writeFile(defaultBinary, script);
  await chmod(defaultBinary, 0o700);

  const obsState: ObsState = {
    ready: options?.ready ?? true,
    threads: [],
    inactive: options?.inactive ?? 'busy',
  };
  const observations = fakeObservations(obsState);
  const repairRoot = join(directory, 'ci-repair');
  const worker = t3CiRepair({
    binary: options?.binary ?? defaultBinary,
    project,
    projectId: 'project-id',
    mcpEndpoint: 'http://127.0.0.1:1/mcp',
    mcpAuthorization: fileMcpAuthorization(join(directory, 'auth')),
    directory: repairRoot,
    trustedBase: base,
    observations,
    readExecution: options?.readExecution ?? (async () => undefined),
    ignoredChecks: Effect.succeed(options?.ignoredChecks ?? ['ignored-check']),
    policyUrl: () => options?.policyUrl,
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

  const readLaunches = async (): Promise<{ title: string; branch: string; message: string }[]> => {
    try {
      const text = (await readFile(launchesPath, 'utf8')).trim();
      return text ? text.split('\n').map((line) => JSON.parse(line)) : [];
    } catch {
      return [];
    }
  };

  return {
    directory,
    repairRoot,
    ownerDir: repairOwnerDirectory(repairRoot, action, comparison),
    worktree,
    wt,
    base,
    fixHead,
    obsState,
    observations,
    worker,
    action,
    comparison,
    readLaunches,
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
}

it(
  'parks before launching when observation inventory is not ready',
  drivenAdapterIntegrationTests,
  async () => {
    const f = await setupCiRepairFixture({ ready: false });
    try {
      expect(
        await Effect.runPromise(
          f.worker.run(f.action, f.comparison, {
            allowLaunch: true,
            trustedHead: false,
            failingChecks: ['ci/test'],
            authorizeLaunch: () => Effect.succeed(true),
          })
        )
      ).toBe('parked');
      expect(await f.readLaunches()).toEqual([]);
    } finally {
      await f.cleanup();
    }
  }
);

it(
  'parks when all failing checks are ignored or launch authorization declines',
  drivenAdapterIntegrationTests,
  async () => {
    const f = await setupCiRepairFixture({ ready: true, ignoredChecks: ['ignored-check'] });
    try {
      expect(
        await Effect.runPromise(
          f.worker.run(f.action, f.comparison, {
            allowLaunch: true,
            trustedHead: true,
            failingChecks: ['ignored-check'],
            authorizeLaunch: () => Effect.succeed(true),
          })
        )
      ).toBe('parked');

      expect(
        await Effect.runPromise(
          f.worker.run(f.action, f.comparison, {
            allowLaunch: true,
            trustedHead: true,
            failingChecks: ['ci/test'],
            authorizeLaunch: () => Effect.succeed(false),
          })
        )
      ).toBe('parked');

      expect(await f.readLaunches()).toEqual([]);
    } finally {
      await f.cleanup();
    }
  }
);

it(
  'parks without launching when launch preparation fails',
  drivenAdapterIntegrationTests,
  async () => {
    const f = await setupCiRepairFixture({
      ready: true,
      readExecution: () => Promise.reject(new Error('execution settings unavailable')),
    });
    try {
      expect(
        await Effect.runPromise(
          f.worker.run(f.action, f.comparison, {
            allowLaunch: true,
            trustedHead: true,
            failingChecks: ['ci/test'],
            authorizeLaunch: () => Effect.succeed(true),
          })
        )
      ).toBe('parked');
      expect(await f.readLaunches()).toEqual([]);
    } finally {
      await f.cleanup();
    }
  }
);

it(
  'launches a CI repair worker with applicable checks, reports stopped once idle, and releases identity',
  drivenAdapterIntegrationTests,
  async () => {
    const f = await setupCiRepairFixture({
      ready: true,
      ignoredChecks: ['ignored-check'],
      policyUrl: 'https://example.invalid/ci-policy',
    });
    try {
      expect(
        await Effect.runPromise(
          f.worker.run(f.action, f.comparison, {
            allowLaunch: true,
            trustedHead: false,
            failingChecks: ['ci/test', 'ignored-check'],
            authorizeLaunch: () => Effect.succeed(true),
          })
        )
      ).toBe('pending');

      const launches = await f.readLaunches();
      expect(launches).toHaveLength(1);
      const { title, branch } = launches[0];

      f.obsState.threads = [
        {
          threadId: 't1',
          title,
          branch,
          status: 'running',
          projectId: 'project-id',
          worktreePath: f.worktree,
          latestRunId: 'r1',
        },
      ];
      expect(
        await Effect.runPromise(
          f.worker.run(f.action, f.comparison, {
            allowLaunch: true,
            trustedHead: false,
            failingChecks: ['ci/test'],
            authorizeLaunch: () => Effect.succeed(true),
          })
        )
      ).toBe('pending');

      f.obsState.threads[0].status = 'completed';
      f.obsState.inactive = 'idle';
      expect(
        await Effect.runPromise(
          f.worker.run(f.action, f.comparison, {
            allowLaunch: true,
            trustedHead: false,
            failingChecks: ['ci/test'],
            authorizeLaunch: () => Effect.succeed(true),
          })
        )
      ).toEqual({ kind: 'stopped', attemptedChecks: ['ci/test'] });

      await Effect.runPromise(f.worker.release(f.action, f.comparison));
      expect(f.observations.released).toEqual([title]);
    } finally {
      await f.cleanup();
    }
  }
);

it(
  'verifies head ownership across unclaimed, missing, duplicate, owned, busy-unrelated, and idle-foreign commits',
  drivenAdapterIntegrationTests,
  async () => {
    const f = await setupCiRepairFixture({ ready: true });
    try {
      expect(await Effect.runPromise(f.worker.ownsHead(f.action, f.comparison, f.fixHead))).toBe(
        'foreign'
      );

      expect(
        await Effect.runPromise(
          f.worker.run(f.action, f.comparison, {
            allowLaunch: true,
            trustedHead: false,
            failingChecks: ['ci/test'],
            authorizeLaunch: () => Effect.succeed(true),
          })
        )
      ).toBe('pending');
      const [{ title, branch }] = await f.readLaunches();

      expect(await Effect.runPromise(f.worker.ownsHead(f.action, f.comparison, f.fixHead))).toBe(
        'pending'
      );

      f.obsState.threads = [
        {
          threadId: 't1',
          title,
          branch,
          status: 'running',
          projectId: 'project-id',
          worktreePath: f.worktree,
          latestRunId: 'r1',
        },
        {
          threadId: 't2',
          title,
          branch,
          status: 'running',
          projectId: 'project-id',
          worktreePath: f.worktree,
          latestRunId: 'r2',
        },
      ];
      expect(await Effect.runPromise(f.worker.ownsHead(f.action, f.comparison, f.fixHead))).toBe(
        'pending'
      );

      f.wt.git(['branch', branch, f.fixHead]);
      f.obsState.threads = [f.obsState.threads[0]];
      expect(await Effect.runPromise(f.worker.ownsHead(f.action, f.comparison, f.fixHead))).toBe(
        'verified'
      );

      f.wt.git(['checkout', '-b', 'unrelated', f.wt.base]);
      f.wt.git(['commit', '--allow-empty', '-m', 'other']);
      const foreignHead = f.wt.git(['rev-parse', 'HEAD']);
      expect(await Effect.runPromise(f.worker.ownsHead(f.action, f.comparison, foreignHead))).toBe(
        'pending'
      );

      f.obsState.threads[0].status = 'completed';
      f.obsState.inactive = 'idle';
      expect(await Effect.runPromise(f.worker.ownsHead(f.action, f.comparison, foreignHead))).toBe(
        'foreign'
      );
    } finally {
      await f.cleanup();
    }
  }
);

it(
  'records launch-not-started when the T3 CLI reports that T3 refused the launch arguments',
  drivenAdapterIntegrationTests,
  async () => {
    const f = await setupCiRepairFixture({
      ready: true,
      inactive: 'idle',
      ignoredChecks: [],
      binaryScript: (launchesPath) => `#!/usr/bin/env node
require('node:fs').appendFileSync(${JSON.stringify(launchesPath)}, JSON.stringify({ args: process.argv.slice(2) }) + '\\n');
process.stderr.write(${JSON.stringify(argumentsRefusedStderr)});
process.exit(1);
`,
    });
    try {
      const first = await Effect.runPromise(
        f.worker.run(f.action, f.comparison, {
          allowLaunch: true,
          trustedHead: true,
          failingChecks: ['ci/lint'],
          authorizeLaunch: () => Effect.succeed(true),
        })
      );
      expect(first).toEqual({ kind: 'stopped', attemptedChecks: ['ci/lint'] });
      expect(await f.readLaunches()).toHaveLength(1);
      expect(await readRecord(f.ownerDir, 'launch-not-started.json')).toEqual({
        reason: 'T3 refused the arguments',
      });

      expect(
        await Effect.runPromise(
          f.worker.run(f.action, f.comparison, {
            allowLaunch: true,
            trustedHead: true,
            failingChecks: ['ci/lint'],
            authorizeLaunch: () => Effect.succeed(true),
          })
        )
      ).toEqual({ kind: 'stopped', attemptedChecks: ['ci/lint'] });

      expect(
        await Effect.runPromise(
          f.worker.run(f.action, f.comparison, {
            allowLaunch: true,
            trustedHead: true,
            failingChecks: [],
            authorizeLaunch: () => Effect.succeed(true),
          })
        )
      ).toBe('parked');

      expect(await f.readLaunches()).toHaveLength(1);
    } finally {
      await f.cleanup();
    }
  }
);

it(
  'records launch-not-started when spawning the T3 CLI fails with ENOENT',
  drivenAdapterIntegrationTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-ci-repair-enoent-'));
    try {
      const f = await setupCiRepairFixture({
        ready: true,
        inactive: 'idle',
        ignoredChecks: [],
        binary: join(directory, 'missing-t3'),
      });
      try {
        const result = await Effect.runPromise(
          f.worker.run(f.action, f.comparison, {
            allowLaunch: true,
            trustedHead: true,
            failingChecks: ['ci/lint'],
            authorizeLaunch: () => Effect.succeed(true),
          })
        );
        expect(result).toEqual({ kind: 'stopped', attemptedChecks: ['ci/lint'] });
        expect(await readRecord(f.ownerDir, 'launch-not-started.json')).toEqual({
          reason: 'T3 CLI could not start (ENOENT)',
        });
        expect(
          await Effect.runPromise(
            f.worker.run(f.action, f.comparison, {
              allowLaunch: true,
              trustedHead: true,
              failingChecks: [],
              authorizeLaunch: () => Effect.succeed(true),
            })
          )
        ).toBe('parked');
      } finally {
        await f.cleanup();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it(
  'records launch-not-started and reports stopped when T3 runtime is unavailable during launch',
  drivenAdapterIntegrationTests,
  async () => {
    const f = await setupCiRepairFixture({
      ready: true,
      inactive: 'idle',
      ignoredChecks: [],
      binary: () => Promise.reject(new T3RuntimeUnavailable('state-missing', '/missing')),
    });
    try {
      expect(
        await Effect.runPromise(
          f.worker.run(f.action, f.comparison, {
            allowLaunch: true,
            trustedHead: true,
            failingChecks: ['ci/lint'],
            authorizeLaunch: () => Effect.succeed(true),
          })
        )
      ).toEqual({ kind: 'stopped', attemptedChecks: ['ci/lint'] });
      expect(await readRecord(f.ownerDir, 'launch-not-started.json')).toEqual({
        reason: 'T3 runtime unavailable (state-missing)',
      });
    } finally {
      await f.cleanup();
    }
  }
);
