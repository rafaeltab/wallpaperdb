import type {
  GitHub,
  GitHubFailure,
  Stack,
  StackDetails,
  StackPullRequestDetails,
} from '@wallpaperdb/github-sdk';
import { expect, it } from 'vitest';
import {
  type GitHubTester,
  httpDriver,
  runThroughEveryDriver,
  startGitHubTester,
} from '../src/index.js';
import { mainTip } from './fixtures/new-pull-request.js';
import { restUser } from './fixtures/rest-issue.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const repository = 'https://api.github.com/repos/octocat/demo';
const repo = { id: 1, name: 'demo', url: repository };
const octocat = restUser('octocat', 525996631);
const createDocumentation = 'https://docs.github.com/rest/pulls/stacks#create-a-pull-request-stack';
const addDocumentation =
  'https://docs.github.com/rest/pulls/stacks#add-pull-requests-to-a-pull-request-stack';
const notAChain =
  "Pull requests must form a stack, where each PR's base ref is the previous PR's head ref";

const coreFacts = {
  quota: {
    resource: 'core',
    limit: 5000,
    remaining: 4999,
    used: 1,
    resetAt: '2026-01-01T01:00:00.000Z',
    retryAfterSeconds: null,
    graphqlCost: null,
  },
  scopes: ['repo', 'project'],
};

const describeRejection = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

const layers = ['layer-1', 'layer-2', 'layer-3'];

/**
 * Opens pull requests #1 to #3, the first on `main` and each other one on the branch of the one
 * before, and pull request #4 on `main` beside them. Returns the head commit of each layer.
 */
function openChain(tester: GitHubTester): readonly string[] {
  const tips = layers.map((layer) => tester.pushCommit(layer));
  layers.forEach((layer, index) => {
    tester.createPullRequest({
      headRefName: layer,
      baseRefName: layers[index - 1] ?? 'main',
      title: `Layer ${index + 1}`,
    });
  });
  tester.createPullRequest({ headRefName: 'aside', title: 'Aside' });
  return tips;
}

function member(number: number, tips: readonly string[]): StackPullRequestDetails {
  return {
    base: { ref: layers[number - 2] ?? 'main', repo, sha: tips[number - 2] ?? mainTip },
    draft: false,
    head: { ref: layers[number - 1], repo, sha: tips[number - 1] },
    html_url: `https://github.com/octocat/demo/pull/${number}`,
    id: 1000 + number,
    merged_at: null,
    node_id: `PR_${number}`,
    number,
    state: 'open',
    title: `Layer ${number}`,
    url: `${repository}/pulls/${number}`,
    user: octocat,
  };
}

/** Stack #5, which is the number GitHub gives the first stack made after `openChain`. */
function written(tips: readonly string[], members: readonly number[]): StackDetails {
  return {
    base: { ref: 'main' },
    created_at: '2026-01-01T00:01:00Z',
    id: 1005,
    node_id: 'PRS_5',
    number: 5,
    open: true,
    pull_requests: members.map((number) => member(number, tips)),
    url: `${repository}/stacks/5`,
  };
}

function listed(details: StackDetails): Stack {
  return {
    ...details,
    pull_requests: details.pull_requests.map(({ draft, head, merged_at, number, state }) => ({
      draft,
      head: { ref: head.ref, sha: head.sha },
      merged_at,
      number,
      state,
    })),
  };
}

function rejected(status: number, message: string, errors: unknown[] = []) {
  return { ok: false, failure: { kind: 'validation-rejected', status, message, errors } };
}

const missing = (numbers: readonly number[]): GitHubFailure => ({
  kind: 'validation-rejected',
  status: 422,
  message: 'Validation Failed',
  errors: [
    { resource: 'Stack', field: 'pull_requests', code: 'missing', message: null, value: numbers },
  ],
});

it(
  'creates a stack from pull requests and answers with every field of the stack through both drivers',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const tips = openChain(tester);
      tester.advanceTime(60_000);
      return { tips, result: await tester.github.createStack([1, 2]) };
    });

    expect(observed.result).toEqual({
      ok: true,
      value: written(observed.tips, [1, 2]),
      ...coreFacts,
    });
  }
);

it(
  'shows a created stack to a later read of each pull request in it, and of no other',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const tips = openChain(tester);
      tester.advanceTime(60_000);
      await tester.github.createStack([1, 2]);
      const read = (number: number) => tester.github.readPullRequestStacks(number);
      return { tips, stacks: [await read(1), await read(2), await read(3), await read(999)] };
    });

    const stack = listed(written(observed.tips, [1, 2]));
    expect(observed.stacks.map((read) => read.ok && read.value)).toEqual([
      [stack],
      [stack],
      [],
      [],
    ]);
    expect(observed.stacks[0]).toMatchObject({ quota: { resource: 'core', used: 2 } });
  }
);

it(
  'adds a pull request to a stack, answers with the whole stack, and shows it to a later read',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const tips = openChain(tester);
      tester.advanceTime(60_000);
      const created = await tester.github.createStack([1, 2]);
      tester.advanceTime(60_000);
      const added = await tester.github.addPullRequestsToStack(
        created.ok ? created.value.number : 0,
        [3]
      );
      return { tips, added, read: await tester.github.readPullRequestStacks(3) };
    });

    const stack = written(observed.tips, [1, 2, 3]);
    expect(observed.added).toMatchObject({ ok: true, quota: { used: 2 } });
    expect(observed.added.ok && observed.added.value).toEqual(stack);
    expect(observed.read.ok && observed.read.value).toEqual([listed(stack)]);
  }
);

it(
  'shows each pull request of a stack as it is now: a draft, a closed one, and a stack none is open in',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      openChain(tester);
      tester.createStack([1, 2]);
      tester.updatePullRequest(1, { isDraft: true });
      tester.closePullRequest(2);
      const partly = await tester.github.readPullRequestStacks(1);
      tester.closePullRequest(1);
      return { partly, closed: await tester.github.readPullRequestStacks(1) };
    });

    expect(observed.partly).toMatchObject({
      ok: true,
      value: [
        {
          open: true,
          pull_requests: [
            { number: 1, draft: true, state: 'open' },
            { number: 2, draft: false, state: 'closed' },
          ],
        },
      ],
    });
    expect(observed.closed).toMatchObject({ ok: true, value: [{ open: false }] });
  }
);

it.each<[string, readonly number[], GitHubFailure]>([
  [
    'one pull request',
    [1],
    {
      kind: 'validation-rejected',
      status: 422,
      message:
        'Invalid request.\n\nInvalid property /pull_requests: 2 items required; only 1 was supplied.',
      errors: [],
    },
  ],
  [
    'no pull request',
    [],
    {
      kind: 'validation-rejected',
      status: 422,
      message:
        'Invalid request.\n\nInvalid property /pull_requests: 2 items required; only 0 were supplied.',
      errors: [],
    },
  ],
  ['a pull request GitHub does not have', [1, 999, 998], missing([999, 998])],
  [
    'a closed pull request',
    [3, 4],
    {
      kind: 'validation-rejected',
      status: 422,
      message: 'Pull request #4 is closed',
      errors: [],
    },
  ],
  [
    'pull requests that are not based on one another in the order given',
    [2, 1],
    { kind: 'validation-rejected', status: 422, message: notAChain, errors: [] },
  ],
])(
  'rejects a stack of %s as GitHub does, and stacks nothing',
  drivenAdapterIntegrationTests,
  async (_case, pullRequests, failure) => {
    const observed = await runThroughEveryDriver(async (tester) => {
      openChain(tester);
      tester.closePullRequest(4);
      const result = await tester.github.createStack(pullRequests);
      return { result, stacks: await tester.github.readPullRequestStacks(1) };
    });

    expect(observed.result).toEqual({ ok: false, failure, ...coreFacts });
    expect(observed.stacks).toMatchObject({ ok: true, value: [] });
  }
);

it.each([
  ['a pull request', [2, 3], 'Pull request #2 is already part of a stack'],
  ['pull requests', [1, 2], 'Pull requests #1, #2 are already part of a stack'],
])(
  'rejects a stack of %s already in a stack, whether creating one or adding to one',
  drivenAdapterIntegrationTests,
  async (_case, pullRequests, message) => {
    const observed = await runThroughEveryDriver(async (tester) => {
      openChain(tester);
      const stack = tester.createStack([1, 2]);
      return {
        created: await tester.github.createStack(pullRequests),
        added: await tester.github.addPullRequestsToStack(stack, pullRequests),
      };
    });

    expect(observed.created).toMatchObject(rejected(422, message));
    expect(observed.added).toMatchObject(rejected(422, message));
  }
);

it.each<[string, number, readonly number[], GitHubFailure]>([
  [
    'no pull request',
    5,
    [],
    {
      kind: 'validation-rejected',
      status: 422,
      message:
        'Invalid request.\n\nInvalid property /pull_requests: 1 item required; only 0 were supplied.',
      errors: [],
    },
  ],
  [
    'a stack GitHub does not have',
    6,
    [3],
    { kind: 'not-found', status: 404, message: 'Not Found' },
  ],
  [
    'the number of a pull request as the stack',
    1,
    [3],
    { kind: 'not-found', status: 404, message: 'Not Found' },
  ],
  ['a pull request GitHub does not have', 5, [999], missing([999])],
  [
    'a closed pull request',
    5,
    [4],
    { kind: 'validation-rejected', status: 422, message: 'Pull request #4 is closed', errors: [] },
  ],
  [
    'a pull request that is not based on the top of the stack',
    5,
    [3],
    { kind: 'validation-rejected', status: 422, message: notAChain, errors: [] },
  ],
])(
  'rejects an addition of %s as GitHub does, and adds nothing',
  drivenAdapterIntegrationTests,
  async (_case, stack, pullRequests, failure) => {
    const observed = await runThroughEveryDriver(async (tester) => {
      openChain(tester);
      tester.updatePullRequest(3, { baseRefName: 'main' });
      tester.closePullRequest(4);
      tester.createStack([1, 2]);
      const result = await tester.github.addPullRequestsToStack(stack, pullRequests);
      return { result, stacks: await tester.github.readPullRequestStacks(1) };
    });

    expect(observed.result).toEqual({ ok: false, failure, ...coreFacts });
    expect(observed.stacks).toMatchObject({
      ok: true,
      value: [{ number: 5, pull_requests: [{ number: 1 }, { number: 2 }] }],
    });
  }
);

it(
  'rejects a change of the base of a pull request while a stack holds it',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      openChain(tester);
      const stack = tester.createStack([1, 2]);
      const stacked = [
        await tester.github.changePullRequestBase(1, 'aside'),
        await tester.github.changePullRequestBase(2, 'main'),
        await tester.github.changePullRequestBase(1, 'main'),
      ];
      tester.dissolveStack(stack);
      return { stacked, dissolved: await tester.github.changePullRequestBase(2, 'main') };
    });

    const failure = {
      kind: 'validation-rejected',
      status: 422,
      message: 'Validation Failed',
      errors: [
        {
          resource: 'PullRequest',
          field: 'base',
          code: 'invalid',
          message: 'Cannot change the base branch because the pull request is part of a stack.',
          value: null,
        },
      ],
    };
    expect(observed.stacked).toMatchObject([
      { ok: false, failure },
      { ok: false, failure },
      { ok: false, failure },
    ]);
    expect(observed.dissolved).toMatchObject({ ok: true, value: { base: { ref: 'main' } } });
  }
);

it(
  'reads every stack that holds a pull request page by page, the newest first',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      openChain(tester);
      const stacks = [
        tester.createStack([1, 2]),
        tester.createStack([1, 2, 3]),
        tester.createStack([2, 3]),
      ];
      const read = await tester.github.readPullRequestStacks(2, { pageSize: 2 });
      return { stacks, read, requests: tester.requests().map(({ operation }) => operation) };
    });

    expect(observed.stacks).toEqual([5, 6, 7]);
    expect(observed.read).toMatchObject({
      ok: true,
      value: [{ number: 7 }, { number: 6 }, { number: 5 }],
      quota: { used: 2 },
    });
    expect(observed.requests).toEqual(['readPullRequestStacks', 'readPullRequestStacks']);
  }
);

it(
  'numbers a stack like an issue or a pull request, and lets the scenario extend and dissolve it',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      openChain(tester);
      const stack = tester.createStack([1, 2]);
      const issue = tester.createIssue();
      tester.addToStack(stack, [3]);
      const extended = await tester.github.readPullRequestStacks(3);
      tester.dissolveStack(stack);
      return { stack, issue, extended, dissolved: await tester.github.readPullRequestStacks(3) };
    });

    expect(observed).toMatchObject({
      stack: 5,
      issue: 6,
      extended: {
        ok: true,
        value: [{ number: 5, pull_requests: [{ number: 1 }, { number: 2 }, { number: 3 }] }],
      },
      dissolved: { ok: true, value: [] },
    });
  }
);

it.each<[string, (tester: GitHubTester) => void, string]>([
  [
    'a stack of a pull request the repository does not have',
    (tester) => tester.createStack([1, 9]),
    'The simulated repository has no pull request #9.',
  ],
  [
    'a stack of no pull request',
    (tester) => tester.createStack([]),
    'A stack holds at least one pull request.',
  ],
  [
    'an addition to a stack the repository does not have',
    (tester) => tester.addToStack(9, [3]),
    'The simulated repository has no stack #9.',
  ],
  [
    'an addition of a pull request the repository does not have',
    (tester) => tester.addToStack(5, [9]),
    'The simulated repository has no pull request #9.',
  ],
  [
    'the end of a stack the repository does not have',
    (tester) => tester.dissolveStack(9),
    'The simulated repository has no stack #9.',
  ],
])('refuses to script %s', drivenAdapterIntegrationTests, async (_case, statement, message) => {
  const observed = await runThroughEveryDriver(async (tester) => {
    openChain(tester);
    tester.createStack([1, 2]);
    try {
      statement(tester);
      return 'accepted';
    } catch (error) {
      return describeRejection(error);
    }
  });

  expect(observed).toBe(`RangeError: ${message}`);
});

it.each<[string, (github: GitHub) => Promise<unknown>, string]>([
  [
    'the stacks of a pull request number that is not positive',
    (github) => github.readPullRequestStacks(0),
    'A pull request number is a positive integer, not 0.',
  ],
  [
    'stacks read in pages of more than a hundred',
    (github) => github.readPullRequestStacks(1, { pageSize: 101 }),
    'A page holds between 1 and 100 entries, not 101.',
  ],
  [
    'a stack of a pull request number that is not whole',
    (github) => github.createStack([1, 1.5]),
    'A pull request number is a positive integer, not 1.5.',
  ],
  [
    'an addition to a stack number that is not positive',
    (github) => github.addPullRequestsToStack(0, [3]),
    'A stack number is a positive integer, not 0.',
  ],
  [
    'an addition of a pull request number that is not positive',
    (github) => github.addPullRequestsToStack(5, [-1]),
    'A pull request number is a positive integer, not -1.',
  ],
])(
  'refuses %s before any request is made',
  drivenAdapterIntegrationTests,
  async (_case, call, message) => {
    const observed = await runThroughEveryDriver(async (tester) => ({
      rejection: await call(tester.github).catch(describeRejection),
      requests: tester.requests(),
    }));

    expect(observed).toEqual({ rejection: `RangeError: ${message}`, requests: [] });
  }
);

it(
  'records each write of a stack once, whether GitHub applied or rejected it',
  drivenAdapterIntegrationTests,
  async () => {
    const requests = await runThroughEveryDriver(async (tester) => {
      openChain(tester);
      await tester.github.createStack([1, 2]);
      await tester.github.createStack([1, 2]);
      await tester.github.addPullRequestsToStack(5, [3]);
      await tester.github.addPullRequestsToStack(5, [3]);
      return tester.requests();
    });

    const write = {
      api: 'rest',
      resource: 'core',
      cost: 1,
      at: '2026-01-01T00:00:00.000Z',
      failure: null,
    };
    expect(requests).toEqual([
      { operation: 'createStack', ...write },
      { operation: 'createStack', ...write },
      { operation: 'addPullRequestsToStack', ...write },
      { operation: 'addPullRequestsToStack', ...write },
    ]);
  }
);

it(
  'receives each write of a stack as one request, and answers as GitHub’s REST API does',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(
      async (tester) => {
        openChain(tester);
        await tester.github.createStack([1, 2]);
        await tester.github.addPullRequestsToStack(5, [3]);
        const sent = (tester.http?.requests() ?? []).map(({ method, path, body }) => ({
          method,
          path,
          body: JSON.parse(body),
        }));
        tester.dissolveStack(5);
        const post = (path: string, pullRequests: readonly number[]) =>
          fetch(`${tester.http?.baseUrl}/repos/octocat/demo/${path}`, {
            method: 'POST',
            headers: { authorization: `Bearer ${tester.http?.token}` },
            body: JSON.stringify({ pull_requests: pullRequests }),
          });
        const created = await post('stacks', [1, 2]);
        const added = await post('stacks/6/add', [3]);
        const rejected = await post('stacks', [1, 999]);
        const missing = await post('stacks/999/add', [3]);
        return {
          sent,
          created: { status: created.status, location: created.headers.get('location') },
          added: added.status,
          rejected: { status: rejected.status, body: await rejected.json() },
          missing: { status: missing.status, body: await missing.json() },
        };
      },
      { drivers: [httpDriver()] }
    );

    expect(observed).toEqual({
      sent: [
        { method: 'POST', path: '/repos/octocat/demo/stacks', body: { pull_requests: [1, 2] } },
        { method: 'POST', path: '/repos/octocat/demo/stacks/5/add', body: { pull_requests: [3] } },
      ],
      created: { status: 201, location: `${repository}/stacks/6` },
      added: 200,
      rejected: {
        status: 422,
        body: {
          message: 'Validation Failed',
          errors: [{ resource: 'Stack', field: 'pull_requests', code: 'missing', value: [999] }],
          documentation_url: createDocumentation,
          status: '422',
        },
      },
      missing: {
        status: 404,
        body: { message: 'Not Found', documentation_url: addDocumentation, status: '404' },
      },
    });
  }
);

it(
  'announces the other pages of the stacks of a pull request at the repository’s numbered address',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(
      async (tester) => {
        openChain(tester);
        for (const _stack of [1, 2, 3]) tester.createStack([1, 2]);
        const address = `${tester.http?.baseUrl}/repositories/1/stacks?pull_request=1&per_page=1&page=2`;
        const answer = await fetch(address, {
          headers: { authorization: `Bearer ${tester.http?.token}` },
        });
        const stacks = (await answer.json()) as readonly Stack[];
        return {
          link: answer.headers.get('link')?.replaceAll(tester.http?.baseUrl ?? '', ''),
          stacks: stacks.map(({ number }) => number),
        };
      },
      { drivers: [httpDriver()] }
    );

    const page = (number: number) =>
      `</repositories/1/stacks?pull_request=1&per_page=1&page=${number}>`;
    expect(observed).toEqual({
      link: `${page(1)}; rel="prev", ${page(3)}; rel="next", ${page(3)}; rel="last", ${page(1)}; rel="first"`,
      stacks: [6],
    });
  }
);

it.each([
  ['the stacks of a pull request', 'GET', 'stacks?pull_request=1', 'list-pull-request-stacks'],
  ['a new stack', 'POST', 'stacks', 'create-a-pull-request-stack'],
  ['an addition to a stack', 'POST', 'stacks/5/add', 'add-pull-requests-to-a-pull-request-stack'],
])(
  'answers a request for %s in another repository with a 404',
  drivenAdapterIntegrationTests,
  async (_case, method, path, documented) => {
    const observed = await runThroughEveryDriver(
      async (tester) => {
        openChain(tester);
        tester.createStack([1, 2]);
        const answer = await fetch(`${tester.http?.baseUrl}/repos/octocat/other/${path}`, {
          method,
          headers: { authorization: `Bearer ${tester.http?.token}` },
          ...(method === 'POST' ? { body: JSON.stringify({ pull_requests: [3] }) } : {}),
        });
        return { status: answer.status, body: await answer.json() };
      },
      { drivers: [httpDriver()] }
    );

    expect(observed).toEqual({
      status: 404,
      body: {
        message: 'Not Found',
        documentation_url: `https://docs.github.com/rest/pulls/stacks#${documented}`,
        status: '404',
      },
    });
  }
);

it.each([
  [
    'every stack of the repository',
    'GET',
    'stacks',
    undefined,
    'the stacks of a repository without the pull request they hold',
  ],
  [
    'a stack written from anything but pull request numbers',
    'POST',
    'stacks',
    { pull_requests: ['1', '2'] },
    'a stack written from anything but pull request numbers',
  ],
  [
    'an addition of anything beside pull request numbers',
    'POST',
    'stacks/5/add',
    { pull_requests: [3], position: 'top' },
    'a stack written from anything but pull request numbers',
  ],
])(
  'refuses a request for %s',
  drivenAdapterIntegrationTests,
  async (_case, method, path, body, feature) => {
    const tester = await startGitHubTester({ driver: httpDriver() });
    openChain(tester);

    const answer = await fetch(`${tester.http?.baseUrl}/repos/octocat/demo/${path}`, {
      method,
      headers: { authorization: `Bearer ${tester.http?.token}` },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

    expect(answer.status).toBe(501);
    await expect(tester.stop()).rejects.toThrow(`The GitHub tester does not support ${feature}.`);
  }
);
