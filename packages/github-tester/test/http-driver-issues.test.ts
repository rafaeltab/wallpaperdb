import { expect, it } from 'vitest';
import type { GitHubTester } from '../src/index.js';
import { withHttpTester } from './helpers/http-driver.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

it(
  'records the HTTP requests the SDK sent for each issue operation',
  drivenAdapterIntegrationTests,
  async () => {
    await withHttpTester(async (tester) => {
      tester.createIssue();
      await tester.github.readIssue(1, { projectFields: ['Status'] });
      await tester.github.readIssues([1, 2]);
      await tester.github.listIssues({ states: ['OPEN'], pageSize: 5 });
      await tester.github.readIssueBlockedBy(1, { pageSize: 5 });

      const requests = tester.http?.requests() ?? [];
      const graphql = requests.slice(0, 3).map(({ method, path, body }) => {
        const { query, variables } = JSON.parse(body);
        return { method, path, query: /^query \w+/.exec(query)?.[0], variables };
      });
      const variables = { owner: 'octocat', name: 'demo' };
      expect(graphql).toEqual([
        {
          method: 'POST',
          path: '/graphql',
          query: 'query ReadIssue',
          variables: { ...variables, number: 1, projectField0: 'Status' },
        },
        {
          method: 'POST',
          path: '/graphql',
          query: 'query ReadIssues',
          variables: { ...variables, issue0: 1, issue1: 2 },
        },
        {
          method: 'POST',
          path: '/graphql',
          query: 'query ListIssues',
          variables: { ...variables, first: 5, after: null, states: ['OPEN'] },
        },
      ]);
      expect(requests[3]).toMatchObject({
        method: 'GET',
        path: '/repos/octocat/demo/issues/1/dependencies/blocked_by?per_page=5&page=1',
        headers: {
          authorization: 'Bearer github-tester-token',
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
        },
        body: '',
      });
    });
  }
);

/** Makes every issue created before the last one block it, and returns the last one's number. */
function createBlockedIssue(tester: GitHubTester, blockers: number): number {
  const blocking = Array.from({ length: blockers }, () => tester.createIssue());
  const number = tester.createIssue();
  for (const blocker of blocking) tester.addBlockedBy(number, blocker);
  return number;
}

async function get(address: string) {
  const response = await fetch(address, {
    headers: { authorization: 'Bearer github-tester-token' },
  });
  return {
    status: response.status,
    link: response.headers.get('link'),
    resource: response.headers.get('x-ratelimit-resource'),
    remaining: response.headers.get('x-ratelimit-remaining'),
    body: await response.json(),
  };
}

const numbersOf = (body: unknown) => (body as { number: number }[]).map(({ number }) => number);

it(
  'announces the pages of a blocked-by list the way GitHub does, and serves each page it announces',
  drivenAdapterIntegrationTests,
  async () => {
    await withHttpTester(async (tester, baseUrl) => {
      const list = `${baseUrl}/repos/octocat/demo/issues/${createBlockedIssue(tester, 3)}/dependencies/blocked_by`;
      const announced = (page: number, relation: string) =>
        `<${baseUrl}/repositories/1/issues/4/dependencies/blocked_by?per_page=1&page=${page}>; rel="${relation}"`;

      const first = await get(`${list}?per_page=1&page=1`);
      const middle = await get(
        `${baseUrl}/repositories/1/issues/4/dependencies/blocked_by?per_page=1&page=2`
      );
      const last = await get(`${list}?per_page=1&page=3`);
      const beyond = await get(`${list}?per_page=1&page=4`);
      const whole = await get(`${list}?per_page=3`);

      expect([first, middle, last, beyond, whole].map(({ body }) => numbersOf(body))).toEqual([
        [1],
        [2],
        [3],
        [],
        [1, 2, 3],
      ]);
      expect(first.link).toBe(`${announced(2, 'next')}, ${announced(3, 'last')}`);
      expect(middle.link).toBe(
        `${announced(1, 'prev')}, ${announced(3, 'next')}, ${announced(3, 'last')}, ${announced(1, 'first')}`
      );
      expect(last.link).toBe(`${announced(2, 'prev')}, ${announced(1, 'first')}`);
      expect(beyond.link).toBe(
        `${announced(3, 'prev')}, ${announced(3, 'last')}, ${announced(1, 'first')}`
      );
      expect(whole.link).toBeNull();
      expect(whole).toMatchObject({ status: 200, resource: 'core', remaining: '4995' });
    });
  }
);

it(
  'serves thirty blockers a page unless asked otherwise, and never more than a hundred',
  drivenAdapterIntegrationTests,
  async () => {
    await withHttpTester(async (tester, baseUrl) => {
      const list = `${baseUrl}/repos/octocat/demo/issues/${createBlockedIssue(tester, 101)}/dependencies/blocked_by`;

      const [unsized, oversized, unreadable] = [
        await get(list),
        await get(`${list}?per_page=500`),
        await get(`${list}?per_page=many&page=none`),
      ];

      expect([unsized, oversized, unreadable].map(({ body }) => numbersOf(body).length)).toEqual([
        30, 100, 30,
      ]);
    });
  }
);

it(
  'answers a blocker with the fields GitHub derives from its dependencies and sub-issues',
  drivenAdapterIntegrationTests,
  async () => {
    await withHttpTester(async (tester, baseUrl) => {
      const blocker = tester.createIssue({ assignees: ['hubot'] });
      const closedBlocker = tester.createIssue({ state: 'CLOSED' });
      const blocked = tester.createIssue();
      const closedBlocked = tester.createIssue({ state: 'CLOSED' });
      const children = [
        tester.createIssue({ state: 'CLOSED' }),
        tester.createIssue(),
        tester.createIssue(),
      ];
      for (const child of children) tester.setIssueParent(child, blocker);
      tester.addBlockedBy(blocked, blocker);
      tester.addBlockedBy(blocked, closedBlocker);
      tester.addBlockedBy(closedBlocked, blocker);
      tester.addBlockedBy(blocker, closedBlocker);
      tester.updateRepository({ viewerPermission: 'WRITE', visibility: 'PRIVATE' });

      const { body } = await get(
        `${baseUrl}/repos/octocat/demo/issues/${blocked}/dependencies/blocked_by`
      );

      expect(body).toMatchObject([
        {
          number: 1,
          assignee: { login: 'hubot' },
          status: { id: 3, name: 'Todo', category: 'planned' },
          sub_issues_summary: { total: 3, completed: 1, percent_completed: 33 },
          issue_dependencies_summary: {
            blocked_by: 0,
            total_blocked_by: 1,
            blocking: 1,
            total_blocking: 2,
          },
          repository: {
            full_name: 'octocat/demo',
            private: true,
            visibility: 'private',
            open_issues_count: 4,
            permissions: { admin: false, maintain: false, push: true, triage: true, pull: true },
          },
        },
        {
          number: 2,
          assignee: null,
          status: { id: 5, name: 'Done', category: 'completed' },
          sub_issues_summary: { total: 0, completed: 0, percent_completed: 0 },
          issue_dependencies_summary: {
            blocked_by: 0,
            total_blocked_by: 0,
            blocking: 2,
            total_blocking: 2,
          },
        },
      ]);
    });
  }
);

it(
  'answers a blocked-by read of a missing issue or of another repository with a 404',
  drivenAdapterIntegrationTests,
  async () => {
    await withHttpTester(async (tester, baseUrl) => {
      tester.createIssue();

      const answers = [
        await get(`${baseUrl}/repos/octocat/demo/issues/2/dependencies/blocked_by`),
        await get(`${baseUrl}/repos/octocat/missing/issues/1/dependencies/blocked_by`),
        await get(`${baseUrl}/repositories/2/issues/1/dependencies/blocked_by`),
        await get(`${baseUrl}/repos/OctoCat/Demo/issues/1/dependencies/blocked_by`),
      ];

      expect(answers.map(({ status }) => status)).toEqual([404, 404, 404, 200]);
      expect(answers[0]).toEqual({
        status: 404,
        link: null,
        resource: 'core',
        remaining: '4999',
        body: {
          message: 'Not Found',
          documentation_url:
            'https://docs.github.com/rest/issues/issue-dependencies#list-dependencies-an-issue-is-blocked-by',
          status: '404',
        },
      });
    });
  }
);

it(
  "answers a REST read with no quota left in GitHub's wire format",
  drivenAdapterIntegrationTests,
  async () => {
    await withHttpTester(async (tester, baseUrl) => {
      tester.createIssue();
      tester.setQuota('core', { limit: 5000, remaining: 0 });

      const refused = await get(`${baseUrl}/repos/octocat/demo/issues/1/dependencies/blocked_by`);

      expect(refused).toEqual({
        status: 403,
        link: null,
        resource: 'core',
        remaining: '0',
        body: {
          message: 'API rate limit exceeded for user ID 1.',
          documentation_url: 'https://docs.github.com/rest',
          status: '403',
        },
      });
    });
  }
);
