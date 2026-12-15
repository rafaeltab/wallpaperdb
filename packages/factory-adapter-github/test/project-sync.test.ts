import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IndexedProjectItem, ProjectIndex } from '@wallpaperdb/github-sdk';
import type { GitHubTester, NewIssue } from '@wallpaperdb/github-tester';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures';
import { githubObservations } from '../src/index.js';
import {
  type Interception,
  intercepted,
  missing,
  sdkReadsOf,
  withSimulatedGitHub,
} from './fixtures/github-reads.js';

const timestamp = '2026-11-13T12:00:00Z';

function addIssue(github: GitHubTester, issue: NewIssue = {}) {
  const number = github.createIssue({
    title: 'First requirements',
    body: 'Requirements',
    labels: ['ready-for-agent'],
    ...issue,
  });
  github.addProjectItem(number);
  return number;
}

/**
 * Project synchronizations of one GitHub, which holds issue #1 and stays at the second it was
 * created in until a test advances its clock. Each collector has a clock of its own.
 */
function collector(github: GitHubTester, directory: string, interception: Interception = {}) {
  const collected = {
    now: Date.parse('2026-11-13T12:01:00Z'),
    /** How many issues had their details read. */
    details: 0,
    filters: [] as string[],
    interception,
    sync: () => Effect.runPromise(source().read()),
  };
  const observed: Interception = {
    beforeIndex: (query) => {
      collected.filters.push(query);
      return collected.interception.beforeIndex?.(query);
    },
    beforeSelection: (selected) => {
      const { numbers, fields } = selected.issues;
      if (fields.includes('body')) collected.details += numbers.length;
      return collected.interception.beforeSelection?.(selected);
    },
  };
  const source = () =>
    githubObservations(
      sdkReadsOf(intercepted(github.github, { ...collected.interception, ...observed })),
      () => Effect.succeed([]),
      undefined,
      { directory, now: () => collected.now }
    );
  return collected;
}

async function withProject(
  test: (
    fixture: { github: GitHubTester; directory: string } & ReturnType<typeof collector>
  ) => Promise<void>
) {
  const directory = await mkdtemp(join(tmpdir(), 'factory-project-sync-'));
  try {
    await withSimulatedGitHub(timestamp, async (github) => {
      addIssue(github);
      await test(Object.assign(collector(github, directory), { github, directory }));
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function gate() {
  let release = () => {};
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release: () => release() };
}

const withItems =
  (change: (items: readonly IndexedProjectItem[]) => readonly IndexedProjectItem[]) =>
  (index: ProjectIndex) => ({ ...index, items: change(index.items) });

it(
  'collects distinct issues and PRs from multiple nonempty project pages',
  drivenAdapterIntegrationTests,
  async () => {
    await withProject(async ({ github, sync, interception }) => {
      addIssue(github, { title: 'Issue on the second page' });
      github.addProjectItem(
        github.createPullRequest({ headRefName: 'published', title: 'Published work' })
      );
      Object.assign(interception, { pageSize: 1 });

      const facts = await sync();

      expect(
        github.requests().filter(({ operation }) => operation === 'readProjectIndex')
      ).toHaveLength(3);
      expect(facts.issues.map(({ number, title }) => ({ number, title }))).toEqual([
        { number: 1, title: 'First requirements' },
        { number: 2, title: 'Issue on the second page' },
      ]);
      expect(facts.pullRequests.map(({ number, title }) => ({ number, title }))).toEqual([
        { number: 3, title: 'Published work' },
      ]);
    });
  }
);

it(
  'rejects a stale overlapping SQLite publication and preserves the newer details and checkpoint across reopen',
  drivenAdapterIntegrationTests,
  async () => {
    await withProject(async (stale) => {
      const { github, directory } = stale;
      stale.now = Date.parse('2026-11-13T23:58:00Z');
      await stale.sync();
      stale.now = Date.parse('2026-11-13T23:59:00Z');
      github.advanceTime(5000);
      github.updateIssue(1, { title: 'Stale collector details' });
      const entered = gate();
      const resume = gate();
      stale.interception = {
        afterSelection: async ({ issues }) => {
          if (!issues.fields.includes('body')) return;
          entered.release();
          await resume.wait;
        },
      };
      const staleRead = stale.sync();
      void staleRead.catch(() => undefined);
      try {
        await entered.wait;
        github.advanceTime(5000);
        github.updateIssue(1, { title: 'Newer collector details' });
        const winner = collector(github, directory);
        winner.now = Date.parse('2026-11-14T00:01:00Z');
        expect((await winner.sync()).issues[0]?.title).toBe('Newer collector details');
        resume.release();
        await expect(staleRead).rejects.toMatchObject({ _tag: 'Unavailable' });

        const reopened = collector(github, directory);
        reopened.now = Date.parse('2026-11-14T00:02:00Z');
        github.updateIssue(1, { title: 'Unadvertised provider value' });
        expect((await reopened.sync()).issues[0]?.title).toBe('Newer collector details');
        expect(reopened.details).toBe(0);
        expect(reopened.filters).toEqual(['updated:>=2026-11-13']);
      } finally {
        resume.release();
        await staleRead.catch(() => undefined);
      }
    });
  }
);

it(
  'fails on previously readable project content becoming null without replacing its successful checkpoint or cache',
  drivenAdapterIntegrationTests,
  async () => {
    await withProject(async (fixture) => {
      fixture.now = Date.parse('2026-11-13T23:59:00Z');
      await fixture.sync();
      fixture.now = Date.parse('2026-11-14T00:01:00Z');
      fixture.interception = {
        index: withItems((items) => items.map((item) => ({ ...item, content: null }))),
      };
      await expect(fixture.sync()).rejects.toMatchObject({ _tag: 'Unavailable' });
      fixture.interception = {};
      fixture.now = Date.parse('2026-11-14T00:02:00Z');
      expect((await fixture.sync()).issues[0]?.title).toBe('First requirements');
      expect(fixture.details).toBe(1);
      expect(fixture.filters).toEqual(['', 'updated:>=2026-11-12', 'updated:>=2026-11-12']);
    });
  }
);

const listedItem = (id: string, content: IndexedProjectItem['content']): IndexedProjectItem => ({
  id,
  updatedAt: timestamp,
  isArchived: false,
  content,
});

const listedIssue = (number: number, id = `item-${number}`) =>
  listedItem(id, {
    __typename: 'Issue',
    number,
    url: `https://github.com/rafaeltab/wallpaperdb/issues/${number}`,
    state: 'OPEN',
    updatedAt: timestamp,
  });

it.each<[string, (index: ProjectIndex) => ProjectIndex]>([
  [
    'holds an item that cannot be read',
    withItems((items) => [...items, listedItem('unreadable-item', null)]),
  ],
  ['lists an item twice', withItems((items) => [...items, ...items])],
  ['lists an issue in two items', withItems((items) => [...items, listedIssue(1, 'other-item')])],
  [
    'holds more than 5000 items',
    withItems(() => Array.from({ length: 5001 }, (_, index) => listedIssue(index + 1))),
  ],
  [
    'belongs to a repository without a readable default branch',
    (index) => ({ ...index, defaultBranch: null }),
  ],
])('fails discovery when the Project %s', drivenAdapterIntegrationTests, async (_case, index) => {
  await withProject(async (fixture) => {
    fixture.interception = { index };
    await expect(fixture.sync()).rejects.toMatchObject({ _tag: 'Unavailable' });
    expect(fixture.details).toBe(0);
  });
});

it(
  'fails when another Project answers than the one synchronized before',
  drivenAdapterIntegrationTests,
  async () => {
    await withProject(async (fixture) => {
      await fixture.sync();
      fixture.interception = { index: (index) => ({ ...index, projectId: 'another-project' }) };
      await expect(fixture.sync()).rejects.toMatchObject({ _tag: 'Unavailable' });
      fixture.interception = {};
      expect((await fixture.sync()).issues.map(({ number }) => number)).toEqual([1]);
    });
  }
);

it(
  'ignores a readable draft item while preserving local issue discovery',
  drivenAdapterIntegrationTests,
  async () => {
    await withProject(async (fixture) => {
      fixture.interception = {
        index: withItems((items) => [
          ...items,
          listedItem('draft-item', { __typename: 'DraftIssue' }),
        ]),
      };
      expect((await fixture.sync()).issues.map((item) => item.number)).toEqual([1]);
    });
  }
);

it(
  'refreshes markerless shared presentation changes for cached closed dependency context after reopen',
  drivenAdapterIntegrationTests,
  async () => {
    await withProject(async (fixture) => {
      const { github } = fixture;
      github.setLabel('original-label', { color: 'aaaaaa' });
      github.setLabel('other-label', { color: 'bbbbbb' });
      const closed = addIssue(github, { state: 'CLOSED', labels: ['original-label'] });
      github.setProjectFieldValue(closed, 'Priority', 'P1');
      github.addBlockedBy(1, closed);
      expect((await fixture.sync()).issues.find(({ number }) => number === closed)).toMatchObject({
        open: false,
        labelDetails: [{ name: 'original-label', color: 'aaaaaa' }],
        projectPriority: 'P1',
      });
      github.updateIssue(closed, { labels: ['other-label'] });
      github.setProjectFieldValue(closed, 'Priority', 'P2');
      fixture.now += 300_001;
      expect((await fixture.sync()).issues.find(({ number }) => number === closed)).toMatchObject({
        open: false,
        labelDetails: [{ name: 'other-label', color: 'bbbbbb' }],
        projectPriority: 'P2',
      });
      expect(fixture.details).toBe(2);
    });
  }
);

it(
  'reuses unchanged details across SQLite reopen and refreshes content changes independently of the project timestamp',
  drivenAdapterIntegrationTests,
  async () => {
    await withProject(async (fixture) => {
      expect((await fixture.sync()).issues[0]?.title).toBe('First requirements');
      expect((await fixture.sync()).issues[0]?.title).toBe('First requirements');
      expect(fixture.details).toBe(1);
      fixture.github.advanceTime(10_000);
      fixture.github.updateIssue(1, { title: 'Changed requirements' });
      expect((await fixture.sync()).issues[0]?.title).toBe('Changed requirements');
      expect(fixture.details).toBe(2);
    });
  }
);

it(
  'refreshes project fields when only the item timestamp changes',
  drivenAdapterIntegrationTests,
  async () => {
    await withProject(async (fixture) => {
      expect((await fixture.sync()).issues[0]?.projectPriority).toBeNull();
      fixture.github.advanceTime(10_000);
      fixture.github.setProjectFieldValue(1, 'Priority', 'P1');
      expect((await fixture.sync()).issues[0]?.projectPriority).toBe('P1');
      expect(fixture.details).toBe(2);
    });
  }
);

it(
  'refreshes shared label and project presentation when neither update timestamp changes',
  drivenAdapterIntegrationTests,
  async () => {
    await withProject(async (fixture) => {
      await fixture.sync();
      fixture.github.updateIssue(1, { labels: ['agent-queue'] });
      fixture.github.setProjectFieldValue(1, 'Priority', 'P2');
      expect((await fixture.sync()).issues[0]).toMatchObject({
        candidate: false,
        labels: ['agent-queue'],
        projectPriority: 'P2',
      });
      expect(fixture.details).toBe(1);
    });
  }
);

it.each(['item', 'content'])(
  'reuses details only after the later %s timestamp settles',
  drivenAdapterIntegrationTests,
  async (later) => {
    await withProject(async (fixture) => {
      const { github } = fixture;
      github.advanceTime(30_000);
      if (later === 'content') github.updateIssue(1, { body: 'Newer requirements' });
      else github.setProjectFieldValue(1, 'Status', 'Planned');
      fixture.now = Date.parse('2026-11-13T12:01:00Z');
      expect((await fixture.sync()).issues[0]?.title).toBe('First requirements');

      github.updateIssue(1, { title: 'Changed before the marker settled' });
      fixture.now = Date.parse('2026-11-13T12:01:30Z');
      expect((await fixture.sync()).issues[0]?.title).toBe('Changed before the marker settled');

      github.updateIssue(1, { title: 'Unadvertised provider value' });
      fixture.now++;
      expect((await fixture.sync()).issues[0]?.title).toBe('Changed before the marker settled');
      expect(fixture.details).toBe(2);
    });
  }
);

it(
  'discards earlier issue details when a later issue of the same read is missing',
  drivenAdapterIntegrationTests,
  async () => {
    await withProject(async (fixture) => {
      const { github } = fixture;
      const second = addIssue(github);
      expect((await fixture.sync()).issues.map(({ number }) => number)).toEqual([1, second]);

      github.advanceTime(10_000);
      github.updateIssue(1, { title: 'Detail from failed collection' });
      github.updateIssue(second, { title: 'Second issue changed' });
      fixture.now += 60_000;
      fixture.interception = {
        issue: (number) => (number === second ? missing : undefined),
      };
      await expect(fixture.sync()).rejects.toMatchObject({ _tag: 'Unavailable' });
      expect(fixture.details).toBe(4);

      fixture.interception = {};
      github.updateIssue(1, { title: 'Detail from successful retry' });
      expect((await fixture.sync()).issues.map(({ title }) => title)).toEqual([
        'Detail from successful retry',
        'Second issue changed',
      ]);
      expect(fixture.details).toBe(6);
    });
  }
);

it(
  'keeps the successful checkpoint and details when hydration fails across a UTC day boundary',
  drivenAdapterIntegrationTests,
  async () => {
    await withProject(async (fixture) => {
      const { github } = fixture;
      fixture.now = Date.parse('2026-11-13T23:59:00Z');
      await fixture.sync();
      github.advanceTime(12 * 3_600_000);
      github.updateIssue(1, { title: 'Updated scope' });
      fixture.now = Date.parse('2026-11-14T00:01:00Z');
      github.failNextRequest(
        { kind: 'http-status', status: 502 },
        { operation: 'selectIssuesAndPullRequests' }
      );
      await expect(fixture.sync()).rejects.toMatchObject({ _tag: 'Unavailable' });
      fixture.now = Date.parse('2026-11-14T00:02:00Z');
      expect((await fixture.sync()).issues[0]?.title).toBe('Updated scope');
      expect(fixture.filters).toEqual(['', 'updated:>=2026-11-12', 'updated:>=2026-11-12']);
      expect(fixture.details).toBe(3);
    });
  }
);

it(
  'does not publish hydrated details if later relationship collection fails',
  drivenAdapterIntegrationTests,
  async () => {
    await withProject(async (fixture) => {
      const { github } = fixture;
      await fixture.sync();
      github.advanceTime(10_000);
      github.updateIssue(1, { title: 'Updated scope' });
      fixture.interception = {
        beforeSelection: ({ issues }) => {
          if (issues.fields.includes('blockedBy'))
            github.failNextRequest({ kind: 'http-status', status: 502 });
        },
      };
      await expect(fixture.sync()).rejects.toMatchObject({ _tag: 'Unavailable' });
      fixture.interception = {};
      expect((await fixture.sync()).issues[0]?.title).toBe('Updated scope');
      expect(fixture.details).toBe(3);
    });
  }
);

it.each([{ kind: 'page-claims-more-results' }, { kind: 'http-status', status: 502 }] as const)(
  'rejects a Project read that ends with $kind without losing the last successful checkpoint',
  drivenAdapterIntegrationTests,
  async (failure) => {
    await withProject(async (fixture) => {
      fixture.now = Date.parse('2026-11-13T23:59:00Z');
      await fixture.sync();
      fixture.now = Date.parse('2026-11-14T00:01:00Z');
      fixture.github.failNextRequest(failure, { operation: 'readProjectIndex' });
      await expect(fixture.sync()).rejects.toMatchObject({ _tag: 'Unavailable' });
      expect((await fixture.sync()).issues[0]?.number).toBe(1);
      expect(fixture.filters).toEqual(['', 'updated:>=2026-11-12', 'updated:>=2026-11-12']);
      expect(fixture.details).toBe(1);
    });
  }
);

it(
  'keeps missing delta members until a complete membership reconciliation removes them',
  drivenAdapterIntegrationTests,
  async () => {
    await withProject(async (fixture) => {
      expect((await fixture.sync()).issues.map((item) => item.number)).toEqual([1]);
      fixture.github.archiveProjectItem(1);
      fixture.now += 60_000;
      expect((await fixture.sync()).issues.map((item) => item.number)).toEqual([1]);
      fixture.now += 5 * 60_000;
      expect((await fixture.sync()).issues).toEqual([]);
      expect(fixture.filters).toEqual(['', 'updated:>=2026-11-12', '']);
    });
  }
);

it(
  'observes readiness-label removal and closure through changed members',
  drivenAdapterIntegrationTests,
  async () => {
    await withProject(async (fixture) => {
      const { github } = fixture;
      expect((await fixture.sync()).issues[0]?.candidate).toBe(true);
      github.advanceTime(10_000);
      github.updateIssue(1, { labels: [] });
      expect((await fixture.sync()).issues[0]).toMatchObject({
        open: true,
        candidate: false,
        labels: [],
      });
      github.advanceTime(10_000);
      github.updateIssue(1, { state: 'CLOSED' });
      expect((await fixture.sync()).issues).toEqual([]);
    });
  }
);

it(
  'refreshes native blockers even when neither update timestamp changes',
  drivenAdapterIntegrationTests,
  async () => {
    await withProject(async (fixture) => {
      const { github } = fixture;
      const firstIssue = async () =>
        (await fixture.sync()).issues.find(({ number }) => number === 1);
      expect((await firstIssue())?.nativeBlockers).toEqual([]);
      const blocker = github.createIssue({ state: 'CLOSED' });
      github.addBlockedBy(1, blocker);
      expect(await firstIssue()).toMatchObject({ nativeBlockers: [blocker], blockers: [blocker] });
      github.removeBlockedBy(1, blocker);
      expect((await firstIssue())?.nativeBlockers).toEqual([]);
    });
  }
);

it(
  'refreshes PR reviews, mergeability and CI independently of unchanged metadata markers',
  drivenAdapterIntegrationTests,
  async () => {
    await withProject(async (fixture) => {
      const { github } = fixture;
      const head = 'a'.repeat(40);
      const number = github.createPullRequest({
        headRefName: 'issue-3',
        headRefOid: head,
        title: 'Published work',
        mergeable: 'MERGEABLE',
        reviewDecision: 'REVIEW_REQUIRED',
      });
      github.addProjectItem(number);
      github.startCheck(head, 'E2E Tests');
      expect((await fixture.sync()).pullRequests[0]).toMatchObject({
        title: 'Published work',
        review: 'REVIEW_REQUIRED',
        ci: 'PENDING',
        mergeability: 'MERGEABLE',
      });
      github.updatePullRequest(number, {
        mergeable: 'CONFLICTING',
        reviewDecision: 'CHANGES_REQUESTED',
      });
      github.completeCheck(head, 'E2E Tests', { conclusion: 'FAILURE' });
      expect((await fixture.sync()).pullRequests[0]).toMatchObject({
        title: 'Published work',
        review: 'CHANGES_REQUESTED',
        ci: 'FAILURE',
        mergeability: 'CONFLICTING',
      });
    });
  }
);
