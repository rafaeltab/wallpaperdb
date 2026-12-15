import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import {
  acquireCycle,
  childEnvironment,
  command,
  durabilitySettings,
  initializeNamespace,
  initializeState,
  proposedActionSchema,
  publisher,
  readRecord,
  recordNames,
  replaceProgress,
  requiredRecord,
  resolveExecutable,
  stateDirectory,
} from '../src/index.js';
import { drivenAdapterIntegrationTests, functionalDetailTests } from './helpers/tags.js';

function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('Expected the operation to throw');
}

const commit = 'a'.repeat(40);
const job = {
  id: 'retained-job',
  issue: 42,
  issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/42',
  base: commit,
  context: 'Retained scope',
  branch: 'factory/42',
  createdAt: 100,
  expectedStage: 'implementation' as const,
};
const stage = {
  index: 0,
  stage: 'implementation' as const,
  threadId: 'retained-thread',
  commit,
  previousRunId: null,
};

async function legacyRecord(root: string, name: string, value: unknown) {
  const path = join(root, name);
  await mkdir(dirname(path), { recursive: true });
  const bytes = JSON.stringify(value);
  await writeFile(path, bytes);
  return bytes;
}

it(
  'initializes SQLite with DELETE journaling and EXTRA sync and resolves relative stateDirectory',
  drivenAdapterIntegrationTests,
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'factory-platform-'));
    const nested = join(root, 'new', 'state');
    try {
      expect(initializeState(nested)).toEqual({ format: 2, records: 0 });
      expect(durabilitySettings(nested)).toEqual({ journalMode: 'delete', synchronous: 3 });
      expect(stateDirectory('relative-sub/state').endsWith('relative-sub/state')).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

it(
  'publishes revisioned records sequentially, rejects gapped or duplicate revisions, and reads required records',
  drivenAdapterIntegrationTests,
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'factory-platform-publish-'));
    const nested = join(root, 'state');
    try {
      initializeState(nested);
      const ns = join(nested, 'issue-42');
      initializeNamespace(ns);
      const publish = publisher(ns);

      expect(await publish('control-1.json', { revision: 1, cancelled: false, claimed: [] })).toBe(
        false
      );
      expect(await publish('control-0.json', { revision: 0, cancelled: false, claimed: [] })).toBe(
        true
      );
      expect(await publish('control-0.json', { revision: 0, cancelled: false, claimed: [] })).toBe(
        false
      );
      expect(await publish('control-1.json', { revision: 1, cancelled: false, claimed: [] })).toBe(
        true
      );
      expect(await readRecord(ns, 'control-1.json')).toEqual({
        revision: 1,
        cancelled: false,
        claimed: [],
      });
      expect(await requiredRecord(ns, 'control-0.json')).toEqual({
        revision: 0,
        cancelled: false,
        claimed: [],
      });
      const missing = await requiredRecord(ns, 'missing.json').catch((error: unknown) => error);
      expect(missing).toBeInstanceOf(Error);
      expect(missing).toMatchObject({
        _tag: 'MissingDurableRecordError',
        name: 'MissingDurableRecordError',
        message: 'Missing durable record',
        code: 'ENOENT',
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

it(
  'replaces recovery progress and lists namespaces and record names',
  drivenAdapterIntegrationTests,
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'factory-platform-progress-'));
    const nested = join(root, 'state');
    try {
      initializeState(nested);
      const ns = join(nested, 'issue-42');
      initializeNamespace(ns);
      const publish = publisher(ns);
      expect(await publish('control-0.json', { revision: 0, cancelled: false, claimed: [] })).toBe(
        true
      );

      await replaceProgress(ns, { step: 1 });
      await replaceProgress(ns, { step: 2 });
      expect(await readRecord(ns, 'recovery-progress.json')).toEqual({ step: 2 });

      expect(await recordNames(nested)).toEqual(['issue-42']);
      expect(await recordNames(ns)).toEqual(['control-0.json', 'recovery-progress.json']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

it(
  'imports legacy JSON journals across all supported namespaces and skips crash debris and scratch directories',
  drivenAdapterIntegrationTests,
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'factory-platform-legacy-'));
    const opPath = `joins/${'c'.repeat(64)}`;
    const snapshot: Record<string, unknown> = {
      'format.json': { format: 1 },
      'intent.json': job,
      'launch-claimed.json': { version: 1 },
      'stage-0.json': stage,
      'stage-0-run.json': { ...stage, runId: 'retained-run' },
      'control-0.json': { revision: 0, cancelled: false, claimed: [0] },
      'wait-0.json': { revision: 0, progress: 'retained-run', deadline: 3600100, nudged: true },
      'schedule-0.json': {
        revision: 0,
        concurrency: 2,
        allowance: 3,
        paused: true,
        admissions: [],
      },
      'planner/planner-0.json': {
        revision: 0,
        requestId: 'unknown-launch',
        input: 'Retained planner context',
        deadline: 1000,
      },
      [`${opPath}/intent.json`]: { groups: [], members: [102] },
      [`joins/writers/${'d'.repeat(64)}/writer-0.json`]: { key: 'retained-owner' },
      [`${opPath}/recovery/${'e'.repeat(64)}/launch.json`]: { threadId: 'retained-recovery' },
      [`joins/manual/42/${commit}/resolution.json`]: { commit },
    };
    try {
      await writeFile(join(root, '.tmp-debris.json'), '{broken');
      await mkdir(join(root, 'repo'), { recursive: true });
      await writeFile(join(root, 'repo', 'intent.json'), '{ignored');
      for (const [name, value] of Object.entries(snapshot)) {
        await legacyRecord(root, name, value);
      }
      expect(initializeState(root)).toEqual({ format: 2, records: 12 });
      expect(initializeState(root)).toEqual({ format: 2, records: 12 });
      expect(await readRecord(join(root, 'planner'), 'planner-0.json')).toEqual(
        snapshot['planner/planner-0.json']
      );
      expect(await readdir(root)).toContain('factory.sqlite');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

it('rejects unsupported legacy format.json', drivenAdapterIntegrationTests, async () => {
  const root = await mkdtemp(join(tmpdir(), 'factory-platform-bad-format-'));
  try {
    await writeFile(join(root, 'format.json'), '{"format":99}');
    const failure = thrownBy(() => initializeState(root));
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({
      _tag: 'DurableStateError',
      name: 'DurableStateError',
      message: 'Unsupported legacy format',
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('rejects gapped legacy revision history', drivenAdapterIntegrationTests, async () => {
  const root = await mkdtemp(join(tmpdir(), 'factory-platform-gapped-'));
  try {
    await legacyRecord(root, 'control-1.json', { revision: 1, cancelled: false, claimed: [] });
    expect(() => initializeState(root)).toThrow('Incomplete legacy revision history');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  {
    label: 'mismatched record revision',
    name: 'control-0.json',
    value: { revision: 9, cancelled: false, claimed: [] },
    expectedError: 'Invalid record revision',
  },
  {
    label: 'mismatched stage index',
    name: 'stage-0.json',
    value: { ...stage, index: 1 },
    expectedError: 'Invalid stage index',
  },
  {
    label: 'non-object opaque legacy record',
    name: `joins/${'a'.repeat(64)}/launch.json`,
    value: null,
    expectedError: 'Invalid legacy record',
  },
])(
  'rejects invalid legacy record with $label',
  drivenAdapterIntegrationTests,
  async ({ name, value, expectedError }) => {
    const root = await mkdtemp(join(tmpdir(), 'factory-platform-bad-record-'));
    try {
      await legacyRecord(root, name, value);
      expect(() => initializeState(root)).toThrow(expectedError);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

it('rejects unsupported future SQLite state format', drivenAdapterIntegrationTests, async () => {
  const root = await mkdtemp(join(tmpdir(), 'factory-platform-future-'));
  try {
    initializeState(root);
    const db = new Database(join(root, 'factory.sqlite'));
    try {
      db.prepare("UPDATE metadata SET value = '3' WHERE key = 'format'").run();
    } finally {
      db.close();
    }
    expect(() => initializeState(root)).toThrow('Unsupported SQLite state format');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it(
  'rejects SQLite state database not using DELETE journal mode',
  drivenAdapterIntegrationTests,
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'factory-platform-wal-'));
    try {
      initializeState(root);
      const walDb = new Database(join(root, 'factory.sqlite'));
      try {
        walDb.pragma('journal_mode = WAL');
      } finally {
        walDb.close();
      }
      expect(() => initializeState(root)).toThrow('DELETE journal mode');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

it('rejects nested SQLite database under state root', drivenAdapterIntegrationTests, async () => {
  const root = await mkdtemp(join(tmpdir(), 'factory-platform-nested-'));
  try {
    const child = join(root, 'issue-42');
    initializeState(child);
    expect(() => initializeState(root)).toThrow('Nested SQLite database');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it(
  'rejects initializing a state root under an ancestor SQLite database',
  drivenAdapterIntegrationTests,
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'factory-platform-ancestor-'));
    try {
      initializeState(root);
      const sub = join(root, 'issue-99');
      await mkdir(sub);
      expect(() => initializeState(sub)).toThrow(/ancestor/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

it(
  'rejects nested SQLite database inside legacy import directory',
  drivenAdapterIntegrationTests,
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'factory-platform-nested-legacy-'));
    try {
      const nestedLegacy = join(root, 'nested-legacy');
      const srcChild = join(root, 'src-child');
      initializeState(srcChild);
      await mkdir(join(nestedLegacy, 'planner'), { recursive: true });
      await cp(join(srcChild, 'factory.sqlite'), join(nestedLegacy, 'planner', 'factory.sqlite'));
      expect(() => initializeState(nestedLegacy)).toThrow('Nested SQLite database');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

it.each(['directory', 'database', 'legacy-file'] as const)(
  'rejects symlinked %s during state initialization',
  drivenAdapterIntegrationTests,
  async (kind) => {
    const root = await mkdtemp(join(tmpdir(), `factory-platform-sym-${kind}-`));
    try {
      const srcChild = join(root, 'src-child');
      initializeState(srcChild);
      const target = join(root, 'target');
      await mkdir(target);
      if (kind === 'directory') {
        await symlink(srcChild, join(target, 'issue-42'));
      } else if (kind === 'database') {
        await symlink(join(srcChild, 'factory.sqlite'), join(target, 'factory.sqlite'));
      } else {
        await symlink(join(srcChild, 'factory.sqlite'), join(target, 'launch-claimed.json'));
      }
      expect(() => initializeState(target)).toThrow(/symlink/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

it(
  'acquires exclusive execution-cycle flock, rejects contention, handles abort, and releases cleanly',
  drivenAdapterIntegrationTests,
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'factory-platform-lock-'));
    try {
      const controller = new AbortController();
      const first = await acquireCycle(dir, controller.signal);
      expect(first).toBeDefined();
      const contended = await acquireCycle(dir, controller.signal);
      expect(contended).toBeUndefined();
      await first?.release();

      const second = await acquireCycle(dir, controller.signal);
      expect(second).toBeDefined();
      await second?.release();

      // Already-aborted signal rejects before spawning.
      const aborted = new AbortController();
      aborted.abort(new Error('already-aborted'));
      await expect(acquireCycle(dir, aborted.signal)).rejects.toThrow('already-aborted');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
);

it(
  'rejects the lost promise with a tagged execution-cycle lock error when flock exits while owned',
  drivenAdapterIntegrationTests,
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'factory-platform-lock-lost-'));
    try {
      const owned = await acquireCycle(dir, new AbortController().signal);
      expect(owned).toBeDefined();
      const lockFile = join(dir, '.execution-cycle.lock');
      const killed = spawnSync('pkill', ['-f', `flock --exclusive --nonblock ${lockFile}`]);
      expect(killed.status).toBe(0);
      const lost = await owned?.lost.catch((error: unknown) => error);
      expect(lost).toBeInstanceOf(Error);
      expect(lost).toMatchObject({
        _tag: 'ExecutionCycleLockError',
        name: 'ExecutionCycleLockError',
        message: 'Execution cycle ownership was lost',
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
);

it(
  'rejects with a tagged execution-cycle lock error when flock cannot open the lock file',
  drivenAdapterIntegrationTests,
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'factory-platform-lock-failure-'));
    try {
      await symlink(join(dir, 'missing', 'lock'), join(dir, '.execution-cycle.lock'));
      const failure = await acquireCycle(dir, new AbortController().signal).catch(
        (error: unknown) => error
      );
      expect(failure).toBeInstanceOf(Error);
      expect(failure).toMatchObject({
        _tag: 'ExecutionCycleLockError',
        name: 'ExecutionCycleLockError',
        message: expect.stringMatching(/^Execution cycle lock failed: /),
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
);

it(
  'executes commands with dynamic executables, environment variables, and stdin input',
  drivenAdapterIntegrationTests,
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'factory-platform-proc-'));
    try {
      expect(await resolveExecutable('/bin/echo')).toBe('/bin/echo');
      expect(await resolveExecutable(async () => '/bin/echo')).toBe('/bin/echo');

      const out = await command(
        async () => process.execPath,
        [
          '-e',
          'let data = ""; process.stdin.on("data", c => data += c); process.stdin.on("end", () => console.log(process.env.TEST_VAR + ":" + Boolean(process.env.PATH) + ":" + data.trim()));',
        ],
        dir,
        undefined,
        { TEST_VAR: 'hello' },
        'world'
      );
      expect(out.trim()).toBe('hello:true:world');

      const inherited = await command(
        process.execPath,
        ['-e', 'console.log(Boolean(process.env.PATH))'],
        dir
      );
      expect(inherited.trim()).toBe('true');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
);

it(
  'returns undefined when omitted and merges overrides with inherited process.env in childEnvironment',
  functionalDetailTests,
  () => {
    expect(childEnvironment()).toBeUndefined();
    const previousBase = process.env.FACTORY_CHILD_ENV_BASE;
    const previousKeep = process.env.FACTORY_CHILD_ENV_KEEP;
    process.env.FACTORY_CHILD_ENV_BASE = 'inherited';
    process.env.FACTORY_CHILD_ENV_KEEP = 'kept';
    try {
      const merged = childEnvironment({
        FACTORY_CHILD_ENV_BASE: 'overridden',
        FACTORY_CHILD_ENV_ADDED: 'added',
      });
      expect(merged).toMatchObject({
        FACTORY_CHILD_ENV_KEEP: 'kept',
        FACTORY_CHILD_ENV_BASE: 'overridden',
        FACTORY_CHILD_ENV_ADDED: 'added',
      });
      expect(process.env.FACTORY_CHILD_ENV_BASE).toBe('inherited');
      expect(process.env.FACTORY_CHILD_ENV_ADDED).toBeUndefined();
    } finally {
      if (previousBase === undefined) delete process.env.FACTORY_CHILD_ENV_BASE;
      else process.env.FACTORY_CHILD_ENV_BASE = previousBase;
      if (previousKeep === undefined) delete process.env.FACTORY_CHILD_ENV_KEEP;
      else process.env.FACTORY_CHILD_ENV_KEEP = previousKeep;
    }
  }
);

it('validates proposed implementation and rebase actions', functionalDetailTests, () => {
  expect(
    proposedActionSchema.parse({
      id: 'impl-1',
      kind: 'implement',
      issue: 1,
      reason: 'Implement #1',
      dependsOn: [],
      base: { kind: 'main' },
    }).kind
  ).toBe('implement');
  expect(
    proposedActionSchema.parse({
      id: 'rebase-2',
      kind: 'rebase',
      reason: 'Rebase #2 onto main',
      dependsOn: ['impl-1'],
      topic: { kind: 'pr', pr: 2, head: commit },
      destination: { kind: 'branch', branch: 'main' },
    }).kind
  ).toBe('rebase');
  expect(() =>
    proposedActionSchema.parse({
      id: 'rebase-bad',
      kind: 'rebase',
      reason: 'Bad branch',
      dependsOn: [],
      topic: { kind: 'pr', pr: 2, head: commit },
      destination: { kind: 'branch', branch: '../bad' },
    })
  ).toThrow();
});
