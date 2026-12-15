import type { Stack, StackDetails, StackPullRequestDetails } from '@wallpaperdb/github-sdk';
import { expect, it } from 'vitest';
import { httpDriver, runThroughEveryDriver, startGitHubTester } from '../src/index.js';
import { mainTip } from './fixtures/new-pull-request.js';
import { restUser } from './fixtures/rest-issue.js';
import { coreFacts, layers, openChain } from './helpers/stacks.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const repository = 'https://api.github.com/repos/octocat/demo';
const repo = { id: 1, name: 'demo', url: repository };
const octocat = restUser('octocat', 525996631);
const createDocumentation = 'https://docs.github.com/rest/pulls/stacks#create-a-pull-request-stack';
const addDocumentation =
  'https://docs.github.com/rest/pulls/stacks#add-pull-requests-to-a-pull-request-stack';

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
      const numbered = tester.createStack([4], { number: 900 });
      tester.addToStack(stack, [3]);
      const extended = await tester.github.readPullRequestStacks(3);
      tester.dissolveStack(stack);
      return {
        stack,
        issue,
        numbered,
        extended,
        dissolved: await tester.github.readPullRequestStacks(3),
      };
    });

    expect(observed).toMatchObject({
      stack: 5,
      issue: 6,
      numbered: 900,
      extended: {
        ok: true,
        value: [{ number: 5, pull_requests: [{ number: 1 }, { number: 2 }, { number: 3 }] }],
      },
      dissolved: { ok: true, value: [] },
    });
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
