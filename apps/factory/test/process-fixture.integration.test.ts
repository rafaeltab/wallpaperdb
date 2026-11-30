import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { stopOwnedProcesses, stopProcess } from './fixtures/processes.js';
import { protocol } from './fixtures/setup.js';

vi.mock('node:fs/promises', { spy: true });

it('waits for incomplete trace appends and rejects malformed complete records', async (t) => {
  const host = await protocol();
  t.onTestFinished(host.cleanup);
  const nativeRead = (await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises'))
    .readFile;
  const call = { binary: 't3', args: ['thread', 'show'] };
  const request = { at: 0, args: ['api', 'graphql'] };
  for (const { filename, read, record } of [
    { filename: 'calls.jsonl', read: host.calls, record: call },
    { filename: 'github-requests.jsonl', read: host.githubRequests, record: request },
  ]) {
    const path = join(host.directory, filename);
    const line = JSON.stringify(record);
    await writeFile(path, `${line}\n${line.slice(0, -3)}`);
    const firstRead = vi.mocked(readFile).mockImplementationOnce(async () => {
      const snapshot = await nativeRead(path, 'utf8');
      await appendFile(path, `${line.slice(-3)}\n`);
      return snapshot;
    });
    try {
      await expect(read()).resolves.toEqual([record, record]);
      expect(firstRead).toHaveBeenCalledWith(path, 'utf8');
    } finally {
      firstRead.mockReset();
    }
    await appendFile(path, '{"unterminated\n{"pending');
    await expect(read()).rejects.toThrow('Unterminated string');
  }
});

it('stops a fixture writer that outlives its killed application parent before removing its directory', async (t) => {
  const host = await protocol();
  const writer = await host.nodeCommand(
    'writer',
    `const { writeFileSync } = require('node:fs');
const write = () => writeFileSync(${JSON.stringify(join(host.directory, 'late-write'))}, 'active');
write();
process.send(process.pid);
setInterval(write, 10);
`
  );
  const parent = await host.nodeCommand(
    'parent',
    `const { spawn } = require('node:child_process');
const writer = spawn(${JSON.stringify(writer)}, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
writer.once('message', (pid) => process.send(pid));
`
  );
  const child = spawn(parent, [], {
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  let writerPid: number | undefined;
  const active = async () => {
    if (writerPid === undefined) return false;
    try {
      const stat = await readFile(`/proc/${writerPid}/stat`, 'utf8');
      const state = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0];
      return state !== 'Z' && state !== 'X';
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
      throw error;
    }
  };
  t.onTestFinished(async () => {
    if (child.pid) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
      }
    }
    await stopProcess(child);
    await vi.waitFor(async () => expect(await active()).toBe(false), {
      timeout: 10000,
      interval: 30,
    });
    await host.cleanup();
  });
  const [pid] = await once(child, 'message');
  if (typeof pid !== 'number') throw new Error('Missing owned writer PID');
  writerPid = pid;
  expect(await readFile(join(host.directory, 'late-write'), 'utf8')).toBe('active');
  await stopProcess(child);
  expect(await active()).toBe(true);
  await stopOwnedProcesses([child]);
  expect(await active()).toBe(false);
  await host.cleanup();
});
