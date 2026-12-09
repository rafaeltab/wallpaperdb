import { cp, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import {
  acquireCycle,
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
  'initializes SQLite with DELETE journaling and EXTRA sync, publishes revisioned records, reads, lists, and replaces progress',
  drivenAdapterIntegrationTests,
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'factory-platform-'));
    const nested = join(root, 'new', 'state');
    try {
      expect(initializeState(nested)).toEqual({ format: 2, records: 0 });
      expect(durabilitySettings(nested)).toEqual({ journalMode: 'delete', synchronous: 3 });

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
      await expect(requiredRecord(ns, 'missing.json')).rejects.toMatchObject({ code: 'ENOENT' });

      await replaceProgress(ns, { step: 1 });
      await replaceProgress(ns, { step: 2 });
      expect(await readRecord(ns, 'recovery-progress.json')).toEqual({ step: 2 });

      expect(await recordNames(nested)).toEqual(['issue-42']);
      expect(await recordNames(ns)).toEqual([
        'control-0.json',
        'control-1.json',
        'recovery-progress.json',
      ]);

      // Relative path resolution works through stateDirectory.
      expect(stateDirectory('relative-sub/state').endsWith('relative-sub/state')).toBe(true);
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

it(
  'rejects invalid legacy records, gapped revisions, unsupported formats, nested/ancestor databases, and symlinks',
  drivenAdapterIntegrationTests,
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'factory-platform-errors-'));
    try {
      // Unsupported legacy format.json.
      const badFormat = join(root, 'bad-format');
      await mkdir(badFormat);
      await writeFile(join(badFormat, 'format.json'), '{"format":99}');
      expect(() => initializeState(badFormat)).toThrow('Unsupported legacy format');

      // Gapped legacy revision history.
      const gapped = join(root, 'gapped');
      await legacyRecord(gapped, 'control-1.json', { revision: 1, cancelled: false, claimed: [] });
      expect(() => initializeState(gapped)).toThrow('Incomplete legacy revision history');

      // Invalid legacy record values (mismatched revision, mismatched stage index, non-object).
      const badRev = join(root, 'bad-rev');
      await legacyRecord(badRev, 'control-0.json', { revision: 9, cancelled: false, claimed: [] });
      expect(() => initializeState(badRev)).toThrow('Invalid record revision');

      const badStage = join(root, 'bad-stage');
      await legacyRecord(badStage, 'stage-0.json', { ...stage, index: 1 });
      expect(() => initializeState(badStage)).toThrow('Invalid stage index');

      const badOpaque = join(root, 'bad-opaque');
      await legacyRecord(badOpaque, `joins/${'a'.repeat(64)}/launch.json`, null);
      expect(() => initializeState(badOpaque)).toThrow('Invalid legacy record');

      // Future SQLite format and non-DELETE journal mode rejection.
      const future = join(root, 'future');
      initializeState(future);
      const db = new Database(join(future, 'factory.sqlite'));
      try {
        db.prepare("UPDATE metadata SET value = '3' WHERE key = 'format'").run();
      } finally {
        db.close();
      }
      expect(() => initializeState(future)).toThrow('Unsupported SQLite state format');

      const walDir = join(root, 'wal');
      initializeState(walDir);
      const walDb = new Database(join(walDir, 'factory.sqlite'));
      try {
        walDb.pragma('journal_mode = WAL');
      } finally {
        walDb.close();
      }
      expect(() => initializeState(walDir)).toThrow('DELETE journal mode');

      // Nested database and ancestor database guards.
      const parent = join(root, 'parent');
      const child = join(parent, 'issue-42');
      initializeState(child);
      expect(() => initializeState(parent)).toThrow('Nested SQLite database');

      const ancestor = join(root, 'ancestor');
      initializeState(ancestor);
      const sub = join(ancestor, 'issue-99');
      await mkdir(sub);
      expect(() => initializeState(sub)).toThrow(/ancestor/);

      // Nested SQLite inside legacy import directory.
      const nestedLegacy = join(root, 'nested-legacy');
      const srcChild = join(root, 'src-child');
      initializeState(srcChild);
      await mkdir(join(nestedLegacy, 'planner'), { recursive: true });
      await cp(join(srcChild, 'factory.sqlite'), join(nestedLegacy, 'planner', 'factory.sqlite'));
      expect(() => initializeState(nestedLegacy)).toThrow('Nested SQLite database');

      // Symlink in durable namespace and symlinked database file.
      const symDir = join(root, 'sym-dir');
      await mkdir(symDir);
      await symlink(srcChild, join(symDir, 'issue-42'));
      expect(() => initializeState(symDir)).toThrow(/symlink/i);

      const symDb = join(root, 'sym-db');
      await mkdir(symDb);
      await symlink(join(srcChild, 'factory.sqlite'), join(symDb, 'factory.sqlite'));
      expect(() => initializeState(symDb)).toThrow(/symlink/i);

      const symLegacy = join(root, 'sym-legacy');
      await mkdir(symLegacy);
      await symlink(join(srcChild, 'factory.sqlite'), join(symLegacy, 'launch-claimed.json'));
      expect(() => initializeState(symLegacy)).toThrow(/symlink/i);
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
          'let data = ""; process.stdin.on("data", c => data += c); process.stdin.on("end", () => console.log(process.env.TEST_VAR + ":" + data.trim()));',
        ],
        dir,
        undefined,
        { TEST_VAR: 'hello' },
        'world'
      );
      expect(out.trim()).toBe('hello:world');
    } finally {
      await rm(dir, { recursive: true, force: true });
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
