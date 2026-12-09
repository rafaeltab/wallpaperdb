import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { fileStore } from '../src/adapters/store/index.js';
import type { Intent } from '@wallpaperdb/factory-capabilities/job';
it(
  'reserves once across independent instances and retains launch claim after reopen',
  drivenAdapterIntegrationTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-'));
    try {
      expect(await Effect.runPromise(fileStore(directory).read())).toBeNull();
      const a = fileStore(directory),
        b = fileStore(directory);
      const intent: Intent = {
        id: 'job-1',
        issueTitle: 'Implement a factory worker',
        issue: 576,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/576',
        base: '4d545298010b8f13883aa6f7cff5d16da808fb91',
        context: 'Read only',
        branch: 'factory/job-1',
        createdAt: 100,
        expectedStage: 'implementation',
      };
      expect(
        (
          await Promise.all([
            Effect.runPromise(a.reserve(intent)),
            Effect.runPromise(b.reserve({ ...intent, id: 'job-2' })),
          ])
        ).sort()
      ).toEqual([false, true]);
      expect(await Effect.runPromise(a.claimLaunch())).toBe(true);
      const reopened = fileStore(directory);
      expect(await Effect.runPromise(reopened.claimLaunch())).toBe(false);
      expect(await Effect.runPromise(reopened.read())).toMatchObject({
        issue: 576,
        expectedStage: 'implementation',
        issueTitle: 'Implement a factory worker',
      });
      await writeFile(join(directory, 'intent.json'), '{broken');
      expect(await Effect.runPromise(reopened.read())).toMatchObject({ id: 'job-1' });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

import { storeContract } from '@wallpaperdb/factory-test-fixtures';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures';
describe('Filesystem job store contract', drivenAdapterIntegrationTests, () => {
  storeContract('filesystem store', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-contract-'));
    return {
      store: fileStore(directory),
      reopen: () => fileStore(directory),
      close: () => rm(directory, { recursive: true, force: true }),
    };
  });
});
