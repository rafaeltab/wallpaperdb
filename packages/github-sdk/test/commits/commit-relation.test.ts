import { describe, expect, it } from 'vitest';
import { changedFiles, divergedComparison } from '../fixtures/commit-responses.js';
import { json, withGitHubStub } from '../helpers/github-stub.js';
import { drivenAdapterIntegrationTests } from '../helpers/tags.js';

describe('commit relation', drivenAdapterIntegrationTests, () => {
  it('reads how two commits relate, however many commits and changed files lie between them', async () => {
    const far = {
      ...divergedComparison,
      ahead_by: 5000,
      behind_by: 3,
      merge_base_commit: { ...divergedComparison.merge_base_commit, sha: 'a'.repeat(40) },
      commits: [],
      files: changedFiles(300),
      total_commits: 5000,
    };
    await withGitHubStub(
      () => json(far),
      async ({ github, requests }) => {
        const result = await github.readCommitRelation('main', 'feature/relate');

        expect(result).toMatchObject({ ok: true });
        expect(result.ok && result.value).toEqual({
          ahead_by: 5000,
          behind_by: 3,
          merge_base_commit: { sha: 'a'.repeat(40) },
          status: 'diverged',
        });
        expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
          'GET /repos/octo-org/demo/compare/main...feature%2Frelate?per_page=1',
        ]);
      }
    );
  });

  it('rejects an empty base or head', async () => {
    await withGitHubStub(
      () => 'drop',
      async ({ github, requests }) => {
        await expect(github.readCommitRelation('', 'main')).rejects.toThrow('A base is not empty.');
        await expect(github.readCommitRelation('main', '')).rejects.toThrow('A head is not empty.');
        expect(requests).toEqual([]);
      }
    );
  });
});
