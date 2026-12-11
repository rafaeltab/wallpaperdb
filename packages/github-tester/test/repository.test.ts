import { expect, it } from 'vitest';
import { runThroughEveryDriver } from '../src/index.js';
import { newRepository } from './fixtures/new-repository.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

it(
  'reads every field of a new repository through both drivers',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver((tester) => tester.github.readRepository());

    expect(result).toEqual({
      ok: true,
      value: newRepository,
      quota: {
        resource: 'graphql',
        limit: 5000,
        remaining: 4999,
        used: 1,
        resetAt: '2026-01-01T01:00:00.000Z',
        retryAfterSeconds: null,
        graphqlCost: 1,
      },
      scopes: ['repo', 'project'],
    });
  }
);

it(
  'shows repository changes made through the DSL through both drivers',
  drivenAdapterIntegrationTests,
  async () => {
    const tip = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

    const result = await runThroughEveryDriver(async (tester) => {
      tester.updateRepository({
        visibility: 'PRIVATE',
        viewerPermission: 'TRIAGE',
        description: 'Wallpapers for everyone',
        hasWikiEnabled: false,
        viewerPossibleCommitEmails: ['octocat@users.noreply.github.com'],
        archivedAt: '2026-02-03T04:05:06Z',
        isArchived: true,
      });
      tester.setDefaultBranch({ name: 'trunk', tip });
      return tester.github.readRepository();
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        ...newRepository,
        visibility: 'PRIVATE',
        isPrivate: true,
        viewerPermission: 'TRIAGE',
        viewerCanAdminister: false,
        description: 'Wallpapers for everyone',
        hasWikiEnabled: false,
        viewerPossibleCommitEmails: ['octocat@users.noreply.github.com'],
        archivedAt: '2026-02-03T04:05:06Z',
        isArchived: true,
        defaultBranchRef: {
          id: 'REF_trunk',
          name: 'trunk',
          prefix: 'refs/heads/',
          target: {
            __typename: 'Commit',
            id: `C_${tip}`,
            oid: tip,
            abbreviatedOid: 'a1b2c3d',
            commitUrl: `https://github.com/octo-org/demo/commit/${tip}`,
            commitResourcePath: `/octo-org/demo/commit/${tip}`,
          },
        },
      },
    });
  }
);

it.each([
  ['PUBLIC', false],
  ['PRIVATE', true],
  ['INTERNAL', true],
] as const)(
  'reports a %s repository as private: %s',
  drivenAdapterIntegrationTests,
  async (visibility, isPrivate) => {
    const result = await runThroughEveryDriver(async (tester) => {
      tester.updateRepository({ visibility });
      return tester.github.readRepository();
    });

    expect(result).toMatchObject({ ok: true, value: { visibility, isPrivate } });
  }
);

it.each([
  ['ADMIN', true],
  ['WRITE', false],
  [null, false],
] as const)(
  'reports whether a viewer with %s permission administers the repository',
  drivenAdapterIntegrationTests,
  async (viewerPermission, viewerCanAdminister) => {
    const result = await runThroughEveryDriver(async (tester) => {
      tester.updateRepository({ viewerPermission });
      return tester.github.readRepository();
    });

    expect(result).toMatchObject({ ok: true, value: { viewerPermission, viewerCanAdminister } });
  }
);

it(
  'simulates the owner, repository and start time the test selects',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver((tester) => tester.github.readRepository(), {
      owner: 'hubot',
      repository: 'wallpapers',
      now: '2030-06-15T12:00:00.000Z',
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        nameWithOwner: 'hubot/wallpapers',
        url: 'https://github.com/hubot/wallpapers',
        owner: { login: 'hubot' },
        createdAt: '2030-06-15T12:00:00.000Z',
      },
      quota: { resetAt: '2030-06-15T13:00:00.000Z' },
    });
  }
);
