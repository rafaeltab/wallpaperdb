import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { captureGitHub } from '../src/capture/index.js';
import { capturedProject, capturedPullRequests } from '../src/capture/operations.js';
import { type GitHubTester, httpDriver, startGitHubTester } from '../src/index.js';
import { token, withCaptureRepository } from './helpers/capture-scenario.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

it.each(['PUBLIC', 'INTERNAL'] as const)(
  'refuses to capture a %s repository',
  drivenAdapterIntegrationTests,
  async (visibility) => {
    await withCaptureRepository(async ({ tester, capture, directory }) => {
      tester.updateRepository({ visibility });

      await expect(capture()).rejects.toThrow(
        `octocat/demo is ${visibility}. Captures are taken only from a private repository.`
      );

      expect(await readdir(directory)).toEqual([]);
      expect(tester.requests().map(({ operation }) => operation)).toEqual(['readRepository']);
    });
  }
);

it('refuses to capture a public Project', drivenAdapterIntegrationTests, async () => {
  await withCaptureRepository(async ({ tester, capture, directory }) => {
    tester.updateProject({ public: true });

    await expect(capture()).rejects.toThrow(
      'Project 2 of octocat is public. Captures are taken only from a private Project.'
    );

    expect(await readdir(directory)).toEqual([]);
    expect(tester.requests().map(({ operation }) => operation)).toEqual([
      'readRepository',
      'readProject',
    ]);
  });
});

it(
  'stores nothing when the capture Project cannot be read',
  drivenAdapterIntegrationTests,
  async () => {
    await withCaptureRepository(async ({ tester, capture, directory }) => {
      tester.failNextRequest({ kind: 'http-status', status: 404 }, { operation: 'readProject' });

      await expect(capture()).rejects.toThrow('Project 2 of octocat could not be read: not-found');

      expect(await readdir(directory)).toEqual([]);
    });
  }
);

it(
  'stores nothing when the capture repository cannot be read',
  drivenAdapterIntegrationTests,
  async () => {
    await withCaptureRepository(async ({ tester, capture, directory }) => {
      tester.failNextRequest({ kind: 'http-status', status: 404 });

      await expect(capture()).rejects.toThrow('octocat/demo could not be read: not-found');

      expect(await readdir(directory)).toEqual([]);
    });
  }
);

it.each<[string, (tester: GitHubTester) => void]>([
  ['has no such pull request', () => {}],
  [
    'has a closed pull request from that branch',
    (tester) => {
      for (let number = 1; number < capturedPullRequests.stackBottom; number += 1) {
        tester.createIssue();
      }
      tester.closePullRequest(tester.createPullRequest({ headRefName: 'capture/stack-a' }));
    },
  ],
  [
    'has a pull request from another branch under that number',
    (tester) => {
      for (let number = 1; number < capturedPullRequests.stackBottom; number += 1) {
        tester.createIssue();
      }
      tester.createPullRequest({ headRefName: 'feature' });
    },
  ],
])(
  'writes nothing to a repository that %s',
  drivenAdapterIntegrationTests,
  async (_case, arrange) => {
    const project = { owner: 'octocat', number: capturedProject.number };
    const tester = await startGitHubTester({ driver: httpDriver(), token, project });
    const directory = await mkdtemp(join(tmpdir(), 'github-captures-'));
    tester.updateRepository({ visibility: 'PRIVATE' });
    arrange(tester);

    const refusal = await captureGitHub({
      baseUrl: tester.http?.baseUrl ?? '',
      token,
      owner: 'octocat',
      repository: 'demo',
      directory,
    }).catch((error: Error) => error.message);
    const stored = await readdir(directory);
    await rm(directory, { recursive: true });
    await tester.stop();

    expect(refusal).toBe(
      'octocat/demo has no open pull request #11 from capture/stack-a. The capture writes only to the pull requests opened for it.'
    );
    expect(stored).toEqual([]);
    expect(tester.requests().map(({ operation }) => operation)).toEqual([
      'readRepository',
      'readProject',
      'readPullRequests',
    ]);
  }
);

it.each([
  [
    'the pull requests it writes to cannot be read',
    'readPullRequests',
    'The pull requests the capture writes to could not be read: server-error (Server Error)',
  ],
  [
    'the stacks of a pull request it stacks cannot be read',
    'readPullRequestStacks',
    'The stacks of pull request #11 could not be read: server-error (Server Error)',
  ],
  [
    'the base of the pull request it retargets cannot be put back',
    'changePullRequestBase',
    'The base of pull request #14 could not be reset: server-error (Server Error)',
  ],
] as const)(
  'stores nothing when %s',
  drivenAdapterIntegrationTests,
  async (_case, operation, message) => {
    await withCaptureRepository(async ({ tester, capture, directory }) => {
      tester.failNextRequest({ kind: 'http-status', status: 503 }, { operation });

      await expect(capture()).rejects.toThrow(message);

      expect(await readdir(directory)).toEqual([]);
    });
  }
);

it('stores nothing when GitHub refuses an operation', drivenAdapterIntegrationTests, async () => {
  await withCaptureRepository(async ({ tester, capture, directory }) => {
    tester.failNextRequest({ kind: 'http-status', status: 503 }, { operation: 'readRateLimit' });

    await expect(capture()).rejects.toThrow('readRateLimit failed: server-error');

    expect(await readdir(directory)).toEqual([]);
  });
});

it(
  'stores the refusal of an operation whose capture is of GitHub refusing it',
  drivenAdapterIntegrationTests,
  async () => {
    await withCaptureRepository(async ({ capture, stored }) => {
      await capture();

      expect(await stored('readWorkflowRunJobs.json')).toMatchObject({
        operation: 'readWorkflowRunJobs',
        exchanges: [
          {
            request: {
              method: 'GET',
              path: '/repos/octocat/demo/actions/runs/999999/jobs?filter=latest&per_page=1&page=1',
            },
            response: { status: 404, body: { message: 'Not Found' } },
          },
        ],
      });
    });
  }
);

it(
  'stores nothing when GitHub refuses an operation in another way than its capture is of',
  drivenAdapterIntegrationTests,
  async () => {
    await withCaptureRepository(async ({ tester, capture, directory }) => {
      tester.failNextRequest(
        { kind: 'http-status', status: 503 },
        { operation: 'readWorkflowRunJobs' }
      );

      await expect(capture()).rejects.toThrow('readWorkflowRunJobs failed: server-error');

      expect(await readdir(directory)).toEqual([]);
    });
  }
);

it(
  'stores nothing when GitHub drops the connection of an operation',
  drivenAdapterIntegrationTests,
  async () => {
    await withCaptureRepository(async ({ tester, capture, directory }) => {
      tester.failNextRequest({ kind: 'unavailable' }, { operation: 'readRateLimit' });

      await expect(capture()).rejects.toThrow('readRateLimit failed: unavailable');

      expect(await readdir(directory)).toEqual([]);
    });
  }
);

it(
  'stores nothing when an answer holds a credential-shaped value',
  drivenAdapterIntegrationTests,
  async () => {
    await withCaptureRepository(async ({ tester, capture, directory }) => {
      const leaked = `ghp_${'a1B2'.repeat(9)}`;
      tester.updateRepository({ description: `Deploy with ${leaked}` });

      const refusal = await capture().catch((error: Error) => error.message);

      expect(refusal).toBe(
        'readRepository holds exchanges.0.response.body.data.repository.description: a GitHub token. Nothing was stored.'
      );
      expect(refusal).not.toContain(leaked);
      expect(await readdir(directory)).toEqual([]);
    });
  }
);

it(
  'stores nothing when the token is left where the scrubbing does not look',
  drivenAdapterIntegrationTests,
  async () => {
    await withCaptureRepository(async ({ tester, capture, directory }) => {
      tester.setQuota(token, { limit: 1 });

      const refusal = await capture().catch((error: Error) => error.message);

      expect(refusal).toBe('readRateLimit holds the token. Nothing was stored.');
      expect(await readdir(directory)).toEqual([]);
    });
  }
);
