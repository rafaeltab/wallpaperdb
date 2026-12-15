import { drivenAdapterIntegrationTests, sendTo } from '@wallpaperdb/factory-test-fixtures';
import { httpDriver } from '@wallpaperdb/github-tester';
import { expect, it } from 'vitest';
import { mainTip } from '../src/index.js';
import { withSimulatedGitHub } from './fixtures/github-reads.js';

it('follows the tip GitHub has for main', drivenAdapterIntegrationTests, () =>
  withSimulatedGitHub(
    '2026-12-01T00:00:00Z',
    async (github) => {
      const readMainTip = mainTip(sendTo(github.github));
      for (const tip of ['a'.repeat(40), 'b'.repeat(40)]) {
        github.setDefaultBranch({ name: 'main', tip });
        expect(await readMainTip()).toBe(tip);
      }

      github.failNextRequest({ kind: 'unavailable' }, { operation: 'readBranchRef' });
      await expect(readMainTip()).rejects.toThrow('GitHub request failed');
    },
    httpDriver()
  )
);
