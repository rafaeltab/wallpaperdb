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

it.each([
  { refusal: { kind: 'http-status', status: 401 }, status: 401, diagnostic: 'authentication' },
  { refusal: { kind: 'http-status', status: 403 }, status: 403, diagnostic: 'permissions' },
  { refusal: { kind: 'http-status', status: 404 }, status: 404, diagnostic: 'not-found' },
  {
    refusal: { kind: 'http-status', status: 502 },
    status: 502,
    diagnostic: 'unclassified-provider-error',
  },
  { refusal: { kind: 'unavailable' }, status: 200, diagnostic: 'connection' },
  {
    refusal: { kind: 'secondary-rate-limit', retryAfterSeconds: 5 },
    status: 403,
    diagnostic: 'rate-limit',
  },
  {
    refusal: {
      kind: 'graphql-errors',
      errors: [{ type: 'INTERNAL', message: 'Something went wrong' }],
    },
    status: 200,
    diagnostic: 'graphql',
  },
] as const)(
  'reports a refused read with a $diagnostic cause',
  drivenAdapterIntegrationTests,
  ({ refusal, status, diagnostic }) =>
    withSimulatedGitHub(
      '2026-12-01T00:00:00Z',
      async (github) => {
        github.failNextRequest(refusal, { operation: 'readBranchRef' });

        const rejection = await mainTip(sendTo(github.github))().catch((error: unknown) => error);

        expect(rejection).toMatchObject({ message: 'GitHub request failed' });
        expect((rejection as Error).cause).toEqual({
          rateLimited: diagnostic === 'rate-limit',
          diagnostics: [diagnostic],
          responses: [expect.objectContaining({ status })],
        });
      },
      httpDriver()
    )
);
