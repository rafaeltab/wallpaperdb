import { readdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { runCapture } from '../src/capture/index.js';
import { capturedPullRequests } from '../src/capture/operations.js';
import { token, withCaptureRepository } from './helpers/capture-scenario.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const storedFiles = [
  'addPullRequestsToStack.json',
  'changePullRequestBase.json',
  'checkIssueAccess.json',
  'checkProjectAccess.json',
  'checkPullRequestAccess.json',
  'compareCommits.json',
  'createStack.json',
  'listIssues.json',
  'listProjectItems.json',
  'listPullRequests.json',
  'listWorkflowRuns.json',
  'readBranchRef.json',
  'readCheckRequirements.json',
  'readCommitRelation.json',
  'readIssue.json',
  'readIssueBlockedBy.json',
  'readIssues.json',
  'readIssuesAndPullRequests.json',
  'readProject.json',
  'readProjectIndex.json',
  'readPullRequest.json',
  'readPullRequestMerge.json',
  'readPullRequestStacks.json',
  'readPullRequests.json',
  'readRateLimit.json',
  'readRepository.json',
  'readWorkflowRunJobs.json',
  'selectIssuesAndPullRequests.json',
  'selectPullRequests.json',
];

it(
  'stores what the SDK sent and GitHub answered for every operation',
  drivenAdapterIntegrationTests,
  async () => {
    await withCaptureRepository(async ({ capture, directory, stored }) => {
      const written = await capture();

      expect(await readdir(directory)).toEqual(storedFiles);
      expect([...written].sort()).toEqual(storedFiles.map((name) => join(directory, name)));
      expect(await stored('readRepository.json')).toMatchObject({
        operation: 'readRepository',
        exchanges: [
          {
            request: {
              method: 'POST',
              path: '/graphql',
              headers: {
                accept: 'application/vnd.github+json',
                'content-type': 'application/json',
                'x-github-api-version': '2022-11-28',
              },
              body: {
                query: expect.stringMatching(/^query ReadRepository\(/),
                variables: { owner: 'octocat', name: 'demo' },
              },
            },
            response: {
              status: 200,
              headers: {
                'content-type': 'application/json; charset=utf-8',
                'x-ratelimit-resource': 'graphql',
              },
              body: {
                data: {
                  repository: { nameWithOwner: 'octocat/demo', visibility: 'PRIVATE' },
                  rateLimit: { cost: 1 },
                },
              },
            },
          },
        ],
      });
      expect(await stored('readRateLimit.json')).toMatchObject({
        operation: 'readRateLimit',
        exchanges: [
          {
            request: { method: 'GET', path: '/rate_limit', body: null },
            response: { status: 200, body: { resources: { core: { limit: 5000 } } } },
          },
        ],
      });
    });
  }
);

it(
  'stores no exchange besides the ones each operation made',
  drivenAdapterIntegrationTests,
  async () => {
    await withCaptureRepository(async ({ capture, stored }) => {
      await capture();

      const captures = await Promise.all(storedFiles.map(stored));
      expect(captures.map(({ exchanges }) => exchanges.length)).toEqual([
        2, 1, 1, 1, 1, 1, 1, 3, 3, 4, 1, 1, 2, 1, 1, 2, 1, 1, 1, 2, 1, 1, 1, 1, 1, 1, 1, 1, 2,
      ]);
    });
  }
);

it('never stores the token', drivenAdapterIntegrationTests, async () => {
  await withCaptureRepository(async ({ capture, directory, stored }) => {
    await capture();

    for (const name of await readdir(directory)) {
      expect(await readFile(join(directory, name), 'utf8')).not.toContain(token);
    }
    const [{ request }] = (await stored('readRepository.json')).exchanges;
    expect(request.headers.authorization).toBe('Bearer <redacted>');
  });
});

it(
  'stores answers without the email addresses of people',
  drivenAdapterIntegrationTests,
  async () => {
    await withCaptureRepository(async ({ tester, capture, stored }) => {
      tester.updateRepository({
        viewerDefaultCommitEmail: 'octocat@example.org',
        viewerPossibleCommitEmails: ['octocat@example.org'],
      });

      await capture();

      expect(await stored('readRepository.json')).toMatchObject({
        exchanges: [
          {
            response: {
              body: {
                data: {
                  repository: {
                    viewerDefaultCommitEmail: 'redacted@example.com',
                    viewerPossibleCommitEmails: ['redacted@example.com'],
                    sshUrl: 'git@github.com:octocat/demo.git',
                  },
                },
              },
            },
          },
        ],
      });
    });
  }
);

it('replaces the stored responses when it runs again', drivenAdapterIntegrationTests, async () => {
  await withCaptureRepository(async ({ tester, capture, stored }) => {
    await capture();
    tester.updateRepository({ description: 'Changed since the last capture' });

    await capture();

    expect(await stored('readRepository.json')).toMatchObject({
      exchanges: [
        {
          response: {
            body: { data: { repository: { description: 'Changed since the last capture' } } },
          },
        },
      ],
    });
  });
});

it(
  'puts the base of the pull request it retargets back, so that it captures the change again',
  drivenAdapterIntegrationTests,
  async () => {
    await withCaptureRepository(async ({ tester, capture, stored }) => {
      await capture();
      await capture();

      const read = await tester.github.readPullRequest(capturedPullRequests.retargeted);
      const changes = read.ok ? read.value.timelineItems : [];
      expect(changes).toMatchObject([
        { previousRefName: 'capture/base-a', currentRefName: 'capture/base-b' },
        { previousRefName: 'capture/base-b', currentRefName: 'capture/base-a' },
        { previousRefName: 'capture/base-a', currentRefName: 'capture/base-b' },
      ]);
      expect(await stored('changePullRequestBase.json')).toMatchObject({
        exchanges: [
          {
            request: { method: 'PATCH', body: { base: 'capture/base-b' } },
            response: { status: 200, body: { base: { ref: 'capture/base-b' } } },
          },
        ],
      });
    });
  }
);

it(
  'dissolves the stack its last run left, so that it captures the stack being created again',
  drivenAdapterIntegrationTests,
  async () => {
    await withCaptureRepository(async ({ tester, github, capture, stored }) => {
      await capture();
      const first = await tester.github.readPullRequestStacks(capturedPullRequests.stackBottom);
      await capture();

      const left = first.ok ? first.value.map(({ number }) => number) : [];
      const { stackBottom, stackSecond, stackAdded } = capturedPullRequests;
      expect(github.unstacked()).toEqual(left);
      expect(await tester.github.readPullRequestStacks(stackAdded)).toMatchObject({
        ok: true,
        value: [
          {
            number: left[0] + 1,
            pull_requests: [
              { number: stackBottom },
              { number: stackSecond },
              { number: stackAdded },
            ],
          },
        ],
      });
      expect(await stored('createStack.json')).toMatchObject({
        exchanges: [
          {
            request: { method: 'POST', body: { pull_requests: [stackBottom, stackSecond] } },
            response: { status: 201, body: { number: left[0] + 1 } },
          },
        ],
      });
      expect(await stored('addPullRequestsToStack.json')).toMatchObject({
        exchanges: [
          { request: { method: 'GET' }, response: { status: 200 } },
          {
            request: { method: 'POST', body: { pull_requests: [stackAdded] } },
            response: { status: 200, body: { number: left[0] + 1 } },
          },
        ],
      });
    });
  }
);

it(
  'stores nothing when a stack its last run left cannot be dissolved',
  drivenAdapterIntegrationTests,
  async () => {
    await withCaptureRepository(async ({ tester, capture, directory }) => {
      const { stackBottom, stackSecond } = capturedPullRequests;
      const stack = tester.createStack([stackBottom, stackSecond]);

      await expect(capture()).rejects.toThrow(
        `Stack #${stack} could not be dissolved: GitHub answered 500.`
      );

      expect(await readdir(directory)).toEqual([]);
      expect(tester.requests().map(({ operation }) => operation)).toEqual([
        'readRepository',
        'readProject',
        'readPullRequests',
        'readPullRequestStacks',
      ]);
    }, 500);
  }
);

it('runs from a token and a repository name alone', drivenAdapterIntegrationTests, async () => {
  await withCaptureRepository(async ({ tester, directory }) => {
    const reported: string[] = [];

    const exitCode = await runCapture(
      { GITHUB_CAPTURE_TOKEN: token, GITHUB_CAPTURE_REPOSITORY: 'octocat/demo' },
      (line) => reported.push(line),
      { baseUrl: tester.http?.baseUrl, directory }
    );

    expect(exitCode).toBe(0);
    expect(await readdir(directory)).toEqual(storedFiles);
    expect(reported).toEqual([
      `Stored 29 captures of octocat/demo in ${directory}: ${storedFiles.join(', ')}`,
    ]);
  });
});

it.each([
  ['no token', { GITHUB_CAPTURE_REPOSITORY: 'octocat/demo' }],
  ['an empty token', { GITHUB_CAPTURE_TOKEN: '', GITHUB_CAPTURE_REPOSITORY: 'octocat/demo' }],
  [
    'a token with a line break',
    { GITHUB_CAPTURE_TOKEN: `${token}\nsecond-line`, GITHUB_CAPTURE_REPOSITORY: 'octocat/demo' },
  ],
  [
    'a token with a space',
    { GITHUB_CAPTURE_TOKEN: `Bearer ${token}`, GITHUB_CAPTURE_REPOSITORY: 'octocat/demo' },
  ],
  ['no repository', { GITHUB_CAPTURE_TOKEN: token }],
  [
    'a repository without an owner',
    { GITHUB_CAPTURE_TOKEN: token, GITHUB_CAPTURE_REPOSITORY: 'demo' },
  ],
  ['a repository path', { GITHUB_CAPTURE_TOKEN: token, GITHUB_CAPTURE_REPOSITORY: 'a/b/c' }],
] as const)(
  'explains what it needs when given %s, without calling GitHub',
  drivenAdapterIntegrationTests,
  async (_missing, environment) => {
    await withCaptureRepository(async ({ tester, directory }) => {
      const reported: string[] = [];

      const exitCode = await runCapture(environment, (line) => reported.push(line), {
        baseUrl: tester.http?.baseUrl,
        directory,
      });

      expect(exitCode).toBe(1);
      expect(reported).toEqual([
        'Set GITHUB_CAPTURE_TOKEN to a GitHub token and GITHUB_CAPTURE_REPOSITORY to the private capture repository as owner/name.',
      ]);
      expect(tester.http?.requests()).toEqual([]);
    });
  }
);

it(
  'never reports the token, even when a refusal repeats it',
  drivenAdapterIntegrationTests,
  async () => {
    const refusing = createServer((request, response) => {
      request.resume();
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ message: `Nothing is visible to ${token}` }));
    });
    await new Promise<void>((resolve) => refusing.listen(0, '127.0.0.1', resolve));
    const { port } = refusing.address() as AddressInfo;
    const reported: string[] = [];

    const exitCode = await runCapture(
      { GITHUB_CAPTURE_TOKEN: token, GITHUB_CAPTURE_REPOSITORY: 'octocat/demo' },
      (line) => reported.push(line),
      { baseUrl: `http://127.0.0.1:${port}`, directory: tmpdir() }
    );
    refusing.closeAllConnections();
    await new Promise<void>((resolve) => refusing.close(() => resolve()));

    expect(exitCode).toBe(1);
    expect(reported).toEqual([
      'octocat/demo could not be read: not-found (Nothing is visible to <redacted>)',
    ]);
  }
);

it('reports why a capture stopped and fails', drivenAdapterIntegrationTests, async () => {
  await withCaptureRepository(async ({ tester, directory }) => {
    tester.updateRepository({ visibility: 'PUBLIC' });
    const reported: string[] = [];

    const exitCode = await runCapture(
      { GITHUB_CAPTURE_TOKEN: token, GITHUB_CAPTURE_REPOSITORY: 'octocat/demo' },
      (line) => reported.push(line),
      { baseUrl: tester.http?.baseUrl, directory }
    );

    expect(exitCode).toBe(1);
    expect(reported).toEqual([
      'octocat/demo is PUBLIC. Captures are taken only from a private repository.',
    ]);
  });
});
