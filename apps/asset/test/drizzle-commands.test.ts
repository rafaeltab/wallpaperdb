import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, readdir, readFile, rm, symlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { commandTests } from './helpers/tags.js';

const exec = promisify(execFile);
let directory: string;

// A copy without migrations or a .env file, so no command reads or changes the checkout's own.
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'asset-drizzle-commands-'));
  for (const file of ['package.json', 'drizzle.config.ts'])
    await copyFile(file, join(directory, file));
  for (const target of ['src', 'node_modules'])
    await symlink(resolve(target), join(directory, target));
});
afterEach(() => rm(directory, { recursive: true, force: true }));

function commandEnv(databaseUrl?: string) {
  const { PATH, HOME } = process.env;
  return databaseUrl === undefined ? { PATH, HOME } : { PATH, HOME, DATABASE_URL: databaseUrl };
}

function runScript(script: string, args: string[] = [], databaseUrl?: string) {
  const npmArgs = args.length === 0 ? ['run', script] : ['run', script, '--', ...args];
  return exec('npm', npmArgs, {
    cwd: directory,
    env: commandEnv(databaseUrl),
    timeout: 45_000,
  });
}

async function createEmptyDatabase(container: StartedPostgreSqlContainer, name: string) {
  const server = new Pool({ connectionString: container.getConnectionUri() });
  try {
    await server.query(`CREATE DATABASE ${name}`);
  } finally {
    await server.end();
  }
  const uri = new URL(container.getConnectionUri());
  uri.pathname = `/${name}`;
  return uri.toString();
}

async function listPublicTables(connectionString: string) {
  const pool = new Pool({ connectionString });
  try {
    const { rows } = await pool.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name"
    );
    return rows.map((row) => row.table_name);
  } finally {
    await pool.end();
  }
}

async function reserveFreePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveReady, rejectReady) => {
    server.once('error', rejectReady);
    server.listen(0, '127.0.0.1', () => resolveReady());
  });
  const address = server.address();
  await new Promise<void>((resolveClosed) => server.close(() => resolveClosed()));
  if (!address || typeof address === 'string') throw new Error('Expected a numeric TCP port');
  return address.port;
}

function signalProcessGroup(pid: number | undefined, signal: NodeJS.Signals) {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // Process group already exited.
  }
}

async function stopProcessGroup(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  signalProcessGroup(child.pid, 'SIGTERM');
  try {
    await once(child, 'close', { signal: AbortSignal.timeout(5_000) });
  } catch {
    signalProcessGroup(child.pid, 'SIGKILL');
    await once(child, 'close', { signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
  }
}

it('generates a migration for re-exported tables without DATABASE_URL', commandTests, async () => {
  await runScript('db:generate');

  const migrations = (await readdir(join(directory, 'drizzle'))).filter((name) =>
    name.endsWith('.sql')
  );
  expect(migrations).toHaveLength(1);
  const sql = await readFile(join(directory, 'drizzle', migrations[0]), 'utf8');
  expect(sql).toContain('CREATE TABLE "asset_configuration"');
  expect(sql).toContain('CREATE TABLE "bulk_generation_plans"');
});

it.each(['db:push', 'db:migrate', 'db:studio'])(
  '%s refuses to run without DATABASE_URL',
  commandTests,
  async (script) => {
    await expect(runScript(script)).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('DATABASE_URL environment variable is required'),
    });
  }
);

describe('with DATABASE_URL', commandTests, () => {
  let container: StartedPostgreSqlContainer;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
  }, 60_000);

  afterAll(async () => {
    await container?.stop();
  });

  it('pushes schema tables including re-exported modules with db:push', async () => {
    const databaseUrl = await createEmptyDatabase(container, 'asset_push_test');

    await runScript('db:push', ['--force'], databaseUrl);

    const tables = await listPublicTables(databaseUrl);
    expect(tables).toEqual(
      expect.arrayContaining([
        'asset_configuration',
        'bulk_generation_plans',
        'analysis_inputs',
        'capability_announcements',
        'owned_assets',
      ])
    );
  }, 60_000);

  it('starts Drizzle Studio against the database with db:studio', async () => {
    const databaseUrl = await createEmptyDatabase(container, 'asset_studio_test');
    const port = await reserveFreePort();
    const readyBanner = `https://local.drizzle.studio?port=${port}`;
    const child = spawn(
      'npm',
      ['run', 'db:studio', '--', '--host', '127.0.0.1', '--port', `${port}`],
      {
        cwd: directory,
        env: commandEnv(databaseUrl),
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    let output = '';
    let exited = false;
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    child.once('close', () => {
      exited = true;
    });

    try {
      await vi.waitFor(
        () => {
          expect(exited || output.includes(readyBanner)).toBe(true);
        },
        { timeout: 30_000, interval: 50 }
      );
      expect(exited, output).toBe(false);
      expect(output).toContain(readyBanner);

      const response = await fetch(`http://127.0.0.1:${port}/`, {
        signal: AbortSignal.timeout(5_000),
      });
      await response.text();
      expect(response.headers.get('access-control-allow-private-network')).toBe('true');
    } finally {
      await stopProcessGroup(child);
    }
  }, 60_000);
});
