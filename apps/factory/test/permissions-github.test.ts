import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';
import { githubRequests, githubPermissionObservations } from '../src/adapters/github/index.js';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures';

it(
  'classifies permission denials, scoped access and unavailable GitHub evidence without writes',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol({ origin: true });
    const lifetime = new AbortController();
    vi.stubEnv('PATH', `${host.directory}:${process.env.PATH}`);
    vi.stubEnv('FACTORY_FIXTURE', host.configFile);
    try {
      await host.save({
        permissions: {
          pulls: { status: 403, error: 'Resource not accessible by personal access token' },
          actions: { status: 403, error: 'Resource not accessible by integration' },
          issues: { body: [] },
          repository: {
            body: { private: false, permissions: { push: true } },
            scopes: 'public_repo, read:project',
          },
          project: {
            body: {
              data: { user: { projectV2: { viewerCanUpdate: false, items: { totalCount: 0 } } } },
            },
          },
        },
      });
      const github = githubRequests({
        project: host.repository,
        directory: host.directory,
        signal: lifetime.signal,
      });
      try {
        expect(await Effect.runPromise(githubPermissionObservations(github.startupRead))).toEqual({
          'actions-read': 'missing',
          'issues-read': 'granted',
          'issues-write': 'granted',
          'pull-requests-read': 'missing',
          'pull-requests-write': 'missing',
          'project-read': 'granted',
          'project-write': 'missing',
        });
        const calls = await host.githubRequests();
        expect(calls.map(({ args }) => args.slice(0, 2))).toEqual(
          expect.arrayContaining([
            ['api', 'repos/rafaeltab/wallpaperdb/pulls?per_page=1'],
            ['api', 'repos/rafaeltab/wallpaperdb/actions/runs?per_page=1'],
            ['api', 'repos/rafaeltab/wallpaperdb/issues?per_page=1'],
            ['api', 'repos/rafaeltab/wallpaperdb'],
            ['api', 'graphql'],
          ])
        );
        for (const { args } of calls) {
          expect(args[0]).toBe('api');
          if (args[1] === 'graphql') expect(args[3]).toMatch(/^query=query\b/);
          else expect(args).toHaveLength(2);
        }

        await host.save({
          permissions: {
            pulls: { status: 403, error: 'Secondary rate limit', retryAfter: '0' },
            issues: { status: 404 },
            repository: { body: { private: false, permissions: { push: true } } },
            project: { body: { data: { user: { projectV2: null } } } },
          },
        });
        expect(await Effect.runPromise(githubPermissionObservations(github.startupRead))).toEqual({
          'actions-read': 'unverified',
          'issues-read': 'unverified',
          'issues-write': 'unverified',
          'pull-requests-read': 'unverified',
          'pull-requests-write': 'unverified',
          'project-read': 'unverified',
          'project-write': 'unverified',
        });
      } finally {
        lifetime.abort();
        await github.drain();
      }
    } finally {
      vi.unstubAllEnvs();
      await host.cleanup();
    }
  }
);
