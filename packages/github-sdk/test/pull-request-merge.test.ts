import { expect, it } from 'vitest';
import { json, withGitHubStub } from './helpers/github-stub.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const merge = {
  base: { ref: 'main', repo: { default_branch: 'main', full_name: 'octo-org/demo' } },
  head: { sha: 'a'.repeat(40) },
  html_url: 'https://github.com/octo-org/demo/pull/9',
  merge_commit_sha: 'b'.repeat(40),
  merged: true,
  merged_at: '2026-01-01T00:00:00Z',
  number: 9,
};

it(
  'reads where a pull request was merged in one REST request',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json({ ...merge, title: 'Use the SDK', body: null }),
      async ({ github, requests }) => {
        expect(await github.readPullRequestMerge(9)).toMatchObject({ ok: true, value: merge });
        expect(requests).toMatchObject([
          { method: 'GET', path: expect.stringMatching(/\/repos\/octo-org\/demo\/pulls\/9$/) },
        ]);
      }
    );
  }
);

it(
  'reports a pull request GitHub does not have as not found',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json({ message: 'Not Found' }, {}, 404),
      async ({ github }) => {
        expect(await github.readPullRequestMerge(9)).toMatchObject({
          ok: false,
          failure: { kind: 'not-found', status: 404 },
        });
      }
    );
  }
);

it('refuses a number that is not positive', drivenAdapterIntegrationTests, async () => {
  await withGitHubStub(
    () => 'drop',
    async ({ github, requests }) => {
      await expect(github.readPullRequestMerge(0)).rejects.toThrow(RangeError);
      expect(requests).toEqual([]);
    }
  );
});
