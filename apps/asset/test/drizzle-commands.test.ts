import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, readdir, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it } from 'vitest';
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

function runWithoutDatabaseUrl(script: string) {
  const { PATH, HOME } = process.env;
  return exec('npm', ['run', script], { cwd: directory, env: { PATH, HOME }, timeout: 45_000 });
}

it('generates a migration for re-exported tables without DATABASE_URL', commandTests, async () => {
  await runWithoutDatabaseUrl('db:generate');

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
    await expect(runWithoutDatabaseUrl(script)).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('DATABASE_URL environment variable is required'),
    });
  }
);
