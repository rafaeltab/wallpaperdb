import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { type Capture, captureGitHub, runCapture } from '../src/capture/index.js';
import { capturedProject, capturedPullRequests } from '../src/capture/operations.js';
import { type GitHubTester, httpDriver, startGitHubTester } from '../src/index.js';
import { holdWhatTheCaptureReads } from './helpers/capture-repository.js';
import { startUnstackingGitHub, type UnstackingGitHub } from './helpers/unstacking-github.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const token = 'capture-test-token-0123456789';
const storedFiles = [
  'addPullRequestsToStack.json',
  'changePullRequestBase.json',
  'compareCommits.json',
  'createStack.json',
  'listIssues.json',
  'listProjectItems.json',
  'listPullRequests.json',
  'listWorkflowRuns.json',
  'readBranchRef.json',
  'readCheckRequirements.json',
  'readIssue.json',
  'readIssueBlockedBy.json',
  'readIssues.json',
  'readIssuesAndPullRequests.json',
  'readProject.json',
  'readPullRequest.json',
  'readPullRequestStacks.json',
  'readPullRequests.json',
  'readRateLimit.json',
  'readRepository.json',
  'readWorkflowRunJobs.json',
];

interface Scenario {
  readonly tester: GitHubTester;
  /** The GitHub the script talks to: the tester's fake server, and what dissolves a stack. */
  readonly github: UnstackingGitHub;
  readonly directory: string;
  /** Captures the simulated GitHub the way the script captures the real one. */
  capture(): Promise<readonly string[]>;
  stored(name: string): Promise<Capture>;
}

/** Stands a private simulated repository in for the capture repository on the real GitHub. */
async function withCaptureRepository(
  run: (scenario: Scenario) => Promise<void>,
  unstackStatus?: number
) {
  const project = { owner: 'octocat', number: capturedProject.number };
  const tester = await startGitHubTester({ driver: httpDriver(), token, project });
  const github = await startUnstackingGitHub(tester, unstackStatus);
  const directory = await mkdtemp(join(tmpdir(), 'github-captures-'));
  const { baseUrl } = github;
  holdWhatTheCaptureReads(tester, 'octocat');
  try {
    await run({
      tester,
      github,
      directory,
      capture: () =>
        captureGitHub({ baseUrl, token, owner: 'octocat', repository: 'demo', directory }),
      stored: async (name) => JSON.parse(await readFile(join(directory, name), 'utf8')),
    });
  } finally {
    await rm(directory, { recursive: true });
    await github.close();
    await tester.stop();
  }
}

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
        2, 1, 1, 1, 3, 3, 4, 1, 1, 2, 1, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1,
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
      `Stored 21 captures of octocat/demo in ${directory}: ${storedFiles.join(', ')}`,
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
