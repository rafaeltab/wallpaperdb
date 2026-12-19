import { execFileSync } from 'node:child_process';
import { admissionVerdict, prerequisiteVerdict } from '@wallpaperdb/factory-capabilities/admission';
import {
  drivenAdapterIntegrationTests,
  protocol,
  sendTo,
} from '@wallpaperdb/factory-test-fixtures';
import type { SelectedPullRequest } from '@wallpaperdb/github-sdk';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import type { VerifiedPrerequisite } from '../src/index.js';
import { githubIssues, githubObservations, syncedAdmission } from '../src/index.js';
import { completedChecks } from './fixtures/check-runs.js';
import {
  type Change,
  type Host,
  type Interception,
  intercepted,
  type Selected,
} from './fixtures/github-reads.js';
import { syncedEvidence } from './fixtures/synced.js';

const connection = <T>(nodes: T[]) => ({ nodes, pageInfo: { hasNextPage: false } });
const issueUrl = (number: number) => `https://github.com/rafaeltab/wallpaperdb/issues/${number}`;
const pullUrl = (number: number) => `https://github.com/rafaeltab/wallpaperdb/pull/${number}`;
const mergedAt = '2026-11-01T00:00:00Z';
const requiredChecks = ['Build, Lint, and Test', 'E2E Tests', 'Container E2E Tests'];

function issue(number: number, overrides: Record<string, unknown> = {}) {
  return {
    number,
    url: issueUrl(number),
    title: `Issue ${number}`,
    body: '',
    state: 'OPEN',
    author: { login: 'rafaeltab' },
    labels: [] as { name: string }[],
    comments: [] as unknown[],
    ...overrides,
  };
}

function pull(number: number, head: string, overrides: Record<string, unknown> = {}) {
  return {
    __typename: 'PullRequest',
    number,
    url: pullUrl(number),
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    headRefOid: head,
    headRefName: `factory/issue-${number}`,
    baseRefOid: 'b'.repeat(40),
    baseRefName: 'main',
    reviewDecision: null,
    reviews: connection([]),
    closingIssuesReferences: connection([]),
    commits: {
      nodes: [
        {
          commit: {
            oid: head,
            statusCheckRollup: {
              state: 'SUCCESS',
              contexts: connection(
                requiredChecks.map((name) => ({
                  __typename: 'CheckRun',
                  id: `${number}-${name}`,
                  name,
                  status: 'COMPLETED',
                  conclusion: 'SUCCESS',
                }))
              ),
            },
          },
        },
      ],
    },
    ...overrides,
  };
}

type FixturePull = ReturnType<typeof pull>;
type FixtureCommit = FixturePull['commits']['nodes'][number]['commit'];

/** The pull request with its head commit's check rollup changed. */
function withRollup(fixture: FixturePull, change: (commit: FixtureCommit) => FixtureCommit) {
  const [node] = fixture.commits.nodes;
  return { ...fixture, commits: { nodes: [{ commit: change(node.commit) }] } };
}

/** The pull request with one check failed on its current head. */
const failedCheck = (fixture: FixturePull, name: string) =>
  withRollup(fixture, (commit) => ({
    ...commit,
    statusCheckRollup: {
      state: 'FAILURE',
      contexts: connection(
        commit.statusCheckRollup.contexts.nodes.map((check) =>
          check.name === name ? { ...check, conclusion: 'FAILURE' } : check
        )
      ),
    },
  }));

async function withGithub(work: (host: Host) => Promise<void>) {
  // A pull request merges at this time, which the stack records below repeat.
  const host = await protocol({ origin: true, github: { now: Date.parse(mergedAt) } });
  const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
  process.env.PATH = `${host.directory}:${previous.path}`;
  process.env.FACTORY_FIXTURE = host.configFile;
  try {
    await work(host);
  } finally {
    process.env.PATH = previous.path;
    if (previous.fixture === undefined) delete process.env.FACTORY_FIXTURE;
    else process.env.FACTORY_FIXTURE = previous.fixture;
    await host.cleanup();
  }
}

/** A real commit on its own branch, so base selection can read it from the repository. */
function publishedHead(host: Host, branch: string) {
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', host.repository, ...args], { encoding: 'utf8' }).trim();
  git('switch', '-c', branch);
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--allow-empty',
    '-m',
    'published prerequisite'
  );
  const head = git('rev-parse', 'HEAD');
  git('switch', 'main');
  return head;
}

/**
 * Candidate #1 waits on open #2, whose pull request #20 is open, and on closed #3, which
 * landed on main through pull request #30.
 */
function project(host: Host, head: string, extra: ReturnType<typeof issue>[] = []) {
  return {
    defaultBranch: { name: 'main', tip: host.base },
    planning: {
      issues: [
        issue(1, {
          body: 'Blocked by: #2\nBlocked by: #3',
          labels: [{ name: 'ready-for-agent' }],
        }),
        issue(2),
        issue(3, { state: 'CLOSED' }),
        ...extra,
      ],
      nativePulls: {
        2: [pull(20, head)],
        3: [
          pull(30, 'c'.repeat(40), {
            state: 'MERGED',
            mergeable: 'UNKNOWN',
            mergedAt,
            mergeCommit: { oid: host.base },
          }),
        ],
      },
    },
  };
}

const sync = (host: Host) =>
  Effect.runPromise(
    githubObservations(sendTo(host.github.github), () => Effect.succeed([])).read()
  );

function evidenceOf(host: Host, published: readonly VerifiedPrerequisite[]) {
  return async () => {
    const facts = await sync(host);
    return Effect.runPromise(
      syncedAdmission({
        project: host.repository,
        facts: Effect.succeed({ facts, complete: true }),
        published: Effect.succeed(published),
        ci: Effect.succeed({ ignored: [], failures: [], managedRebases: [] }),
        now: Effect.succeed(0),
      }).evidence(facts)
    );
  };
}

/** The fresh check of candidate #1 on the facts it was synced with, under this interception. */
async function freshCheck(host: Host, interception: Interception) {
  const head = 'a'.repeat(40);
  await host.save(project(host, head));
  const evidence = await evidenceOf(host, [{ issue: 2, pr: 20, commit: head }])();
  const issues = githubIssues({
    send: sendTo(intercepted(host.github.github, interception)),
    project: host.repository,
    base: host.base,
    synced: () => Effect.succeed(evidence),
  });
  return Effect.runPromise(issues.checkAdmission?.(1) ?? Effect.die('Missing check'));
}

const stackReads = (host: Host) =>
  host.github.requests().filter(({ operation }) => operation === 'readPullRequestStacks');

/** A stack of merged #30 on a lower layer that merged into main at this time, if it did. */
const landingStack = (head: string, landedAt: string | null) => ({
  number: 5,
  base: { ref: 'main' },
  pull_requests: [
    {
      number: 29,
      state: landedAt ? 'closed' : 'open',
      merged_at: landedAt,
      head: { sha: 'd'.repeat(40) },
    },
    { number: 30, state: 'closed', merged_at: mergedAt, head: { sha: head } },
  ],
});

it(
  'collects every fact the admission verdict needs in one general sync',
  drivenAdapterIntegrationTests,
  () =>
    withGithub(async (host) => {
      const head = 'a'.repeat(40);
      await host.save(project(host, head));

      const facts = await sync(host);

      expect(facts.defaultBranch).toEqual({ name: 'main', tip: host.base });
      expect(facts.issues.find((item) => item.number === 1)).toMatchObject({
        onProject: true,
        open: true,
        candidate: true,
        author: 'rafaeltab',
        labels: ['ready-for-agent'],
        projectStatus: 'Planned',
        blockers: [2, 3],
        body: 'Blocked by: #2\nBlocked by: #3',
      });
      expect(facts.issues.find((item) => item.number === 2)).toMatchObject({
        onProject: true,
        open: true,
        pullRequests: [20],
      });
      expect(facts.issues.find((item) => item.number === 3)).toMatchObject({
        onProject: true,
        open: false,
        pullRequests: [30],
      });
      expect(facts.pullRequests.find((item) => item.number === 20)).toMatchObject({
        state: 'OPEN',
        head,
        mergeability: 'MERGEABLE',
        baseBranch: 'main',
        linkedIssues: [2],
        checkRuns: requiredChecks.map((name) => ({ name, state: 'passed', head })),
      });
      expect(facts.pullRequests.find((item) => item.number === 30)).toMatchObject({
        state: 'MERGED',
        linkedIssues: [3],
        landing: { commit: host.base },
      });

      const evidence = await evidenceOf(host, [{ issue: 2, pr: 20, commit: head }])();
      expect(admissionVerdict(1, evidence)).toMatchObject({
        allowed: true,
        blockersReady: true,
        prerequisites: [
          { basis: 'verified-unmerged', issue: 2, pr: 20, commit: head },
          { basis: 'verified-landed', issue: 3, pr: 30, mergeCommit: host.base },
        ],
      });
    })
);

it(
  'syncs and evaluates a larger Project without a request per issue',
  drivenAdapterIntegrationTests,
  () =>
    withGithub(async (host) => {
      const head = 'a'.repeat(40);
      const published = [{ issue: 2, pr: 20, commit: head }];
      const evaluated = async () => {
        const before = host.github.requests().length;
        const admission = syncedAdmission({
          project: host.repository,
          facts: Effect.succeed({ complete: false }),
          published: Effect.succeed(published),
          ci: Effect.succeed({ ignored: [], failures: [], managedRebases: [] }),
          now: Effect.succeed(0),
        });
        const facts = await Effect.runPromise(
          githubObservations(
            sendTo(host.github.github),
            () => Effect.succeed([]),
            admission.evaluate
          ).read()
        );
        const requests = host.github.requests().slice(before);
        return { facts, operations: requests.map(({ operation }) => operation) };
      };

      await host.save(project(host, head));
      const small = await evaluated();
      await host.save(
        project(
          host,
          head,
          [4, 5, 6, 7, 8, 9, 10, 11, 12].map((number) =>
            issue(number, { labels: [{ name: 'ready-for-agent' }] })
          )
        )
      );
      const large = await evaluated();

      expect(small.facts.issues.find((item) => item.number === 1)?.evaluation).toMatchObject({
        allowed: true,
        blockersReady: true,
      });
      expect(
        large.facts.issues.filter((item) => item.evaluation?.allowed).map((item) => item.number)
      ).toEqual([1, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
      // The whole Project arrives in pages and batches; nothing asks about one issue.
      expect(large.operations).toEqual(small.operations);
    })
);

it(
  'makes the fresh admission check one batched request that follows current GitHub state',
  drivenAdapterIntegrationTests,
  () =>
    withGithub(async (host) => {
      const head = 'a'.repeat(40);
      await host.save(project(host, head));
      const evidence = await evidenceOf(host, [{ issue: 2, pr: 20, commit: head }])();
      const selections: Selected[] = [];
      const issues = githubIssues({
        send: sendTo(
          intercepted(host.github.github, {
            beforeSelection: (selected) => {
              selections.push(selected);
            },
          })
        ),
        project: host.repository,
        base: host.base,
        synced: () => Effect.succeed(evidence),
      });
      const check = async () => {
        const before = host.github.requests().length;
        const decision = await Effect.runPromise(
          issues.checkAdmission?.(1) ?? Effect.die('Missing fresh admission check')
        );
        return { decision, requests: host.github.requests().slice(before) };
      };

      const unchanged = await check();
      expect(unchanged.decision).toEqual({ kind: 'admitted' });
      expect(unchanged.requests).toHaveLength(1);
      expect(selections).toEqual([
        {
          issues: { numbers: [1, 2, 3], fields: expect.arrayContaining(['blockedBy', 'labels']) },
          pullRequests: {
            numbers: [20, 30],
            fields: expect.arrayContaining(['headRefOid', 'statusCheckRollup']),
          },
        },
      ]);

      // A new comment and an unrelated label change nothing the admission rules read.
      const relabelled = project(host, head);
      relabelled.planning.issues[0] = issue(1, {
        body: 'Blocked by: #2\nBlocked by: #3',
        labels: [{ name: 'ready-for-agent' }, { name: 'documentation' }],
        comments: [{ author: { login: 'rafaeltab' }, body: 'An unrelated remark' }],
      });
      await host.save(relabelled);
      expect((await check()).decision).toEqual({ kind: 'admitted' });

      // CI failed on the blocker's unchanged head after the sync.
      const failing = project(host, head);
      failing.planning.nativePulls[2] = [failedCheck(pull(20, head), 'E2E Tests')];
      await host.save(failing);
      const failed = await check();
      expect(failed.decision).toEqual({
        kind: 'rejected',
        reason: 'Prerequisite #2 pull request #20 has no eligible CI on its head.',
      });
      expect(failed.requests).toHaveLength(1);

      // The blocker's pull request moved since the sync.
      await host.save(project(host, 'd'.repeat(40)));
      const moved = await check();
      expect(moved.decision).toEqual({
        kind: 'rejected',
        reason: 'Pull request #20 of blocker #2 changed its head or state since the sync.',
      });
      expect(moved.requests).toHaveLength(1);

      // An admission rule fails on current state.
      const unready = project(host, head);
      unready.planning.issues[0] = issue(1, { body: 'Blocked by: #2\nBlocked by: #3' });
      await host.save(unready);
      expect((await check()).decision).toEqual({
        kind: 'rejected',
        reason: 'Issue is not labelled ready-for-agent.',
      });
    })
);

it(
  'checks freshness against the sync the inspection decided on, not a later one',
  drivenAdapterIntegrationTests,
  () =>
    withGithub(async (host) => {
      const head = publishedHead(host, 'factory/issue-2');
      await host.save(project(host, head));
      const published = [{ issue: 2, pr: 20, commit: head }];
      let evidence = await evidenceOf(host, published)();
      const issues = githubIssues({
        send: sendTo(host.github.github),
        project: host.repository,
        base: host.base,
        synced: () => Effect.succeed(evidence),
      });
      // A planner action inspects with its included code named, as its launch path does.
      const inspected = await Effect.runPromise(
        issues.inspect(1, { includeCodeFromIssues: [], explicit: true })
      );
      expect(inspected.blockers).toEqual([2, 3]);

      // The blocker's pull request moves and a later sync already shows the new head.
      await host.save(project(host, 'd'.repeat(40)));
      evidence = await evidenceOf(host, published)();

      expect(
        await Effect.runPromise(
          issues.checkAdmission?.(1) ?? Effect.die('Missing fresh admission check')
        )
      ).toEqual({
        kind: 'rejected',
        reason: 'Pull request #20 of blocker #2 changed its head or state since the sync.',
      });
    })
);

it(
  'treats a merge the local repository has not fetched yet as not delivered',
  drivenAdapterIntegrationTests,
  () =>
    withGithub(async (host) => {
      const fixture = project(host, 'a'.repeat(40));
      // #3 landed after the sync read the default branch tip.
      fixture.planning.nativePulls[3] = [
        pull(30, 'c'.repeat(40), {
          state: 'MERGED',
          mergeable: 'UNKNOWN',
          mergedAt,
          mergeCommit: { oid: 'e'.repeat(40) },
        }),
      ];
      await host.save(fixture);

      const evidence = await evidenceOf(host, [])();

      expect(evidence.defaultBranchContains('e'.repeat(40))).toBe(false);
      expect(prerequisiteVerdict([3], evidence).reason).toContain('main does not contain');
    })
);

it(
  'decides on the latest complete sync while a later sync is still reporting',
  drivenAdapterIntegrationTests,
  () =>
    withGithub(async (host) => {
      const head = 'a'.repeat(40);
      await host.save(project(host, head));
      const complete = await sync(host);
      await host.save(project(host, 'd'.repeat(40)));
      const reporting = await sync(host);
      let stored: { facts?: typeof complete; complete: boolean } = { complete: false };
      let syncs = 0;
      const admission = syncedAdmission({
        project: host.repository,
        facts: Effect.sync(() => stored),
        published: Effect.succeed([]),
        ci: Effect.succeed({ ignored: [], failures: [], managedRebases: [] }),
        now: Effect.succeed(0),
        refresh: () =>
          Effect.sync(() => {
            syncs++;
          }),
      });
      const decidedHead = async () =>
        (await Effect.runPromise(admission.current()))?.facts.pullRequests.find(
          (pull) => pull.number === 20
        )?.evidenceHead;

      // Nothing complete is held yet: an admission question syncs first, and still has none.
      stored = { facts: reporting, complete: false };
      expect(await decidedHead()).toBeUndefined();
      expect(syncs).toBe(1);

      stored = { facts: complete, complete: true };
      expect(await decidedHead()).toBe(head);
      // The next sync has replaced part of the stored facts but has not completed.
      stored = { facts: reporting, complete: false };
      expect(await decidedHead()).toBe(head);
      expect(syncs).toBe(1);

      stored = { facts: reporting, complete: true };
      expect(await decidedHead()).toBe('d'.repeat(40));
    })
);

it(
  'fails the fresh admission check closed when GitHub cannot be read',
  drivenAdapterIntegrationTests,
  () =>
    withGithub(async (host) => {
      const head = 'a'.repeat(40);
      await host.save(project(host, head));
      const evidence = await evidenceOf(host, [{ issue: 2, pr: 20, commit: head }])();
      const issues = githubIssues({
        send: sendTo(host.github.github),
        project: host.repository,
        base: host.base,
        synced: () => Effect.succeed(evidence),
      });

      host.github.failNextRequest({ kind: 'unavailable' });

      await expect(
        Effect.runPromise(issues.checkAdmission?.(1) ?? Effect.die('Missing check'))
      ).rejects.toMatchObject({ operation: 'fresh-admission-check' });
    })
);

const checkedPull = (change: Change<SelectedPullRequest>): Interception => ({
  pullRequest: (number) => (number === 20 ? change : undefined),
});

it.each([
  [
    'are incomplete',
    { failure: { kind: 'incomplete-read', status: 200, message: 'Controlled truncation' } },
  ],
  [
    'belong to another commit',
    {
      fields: {
        statusCheckRollup: {
          ...completedChecks([['Build, Lint, and Test', 'SUCCESS']]),
          commit: { oid: 'f'.repeat(40) },
        },
      },
    },
  ],
] as const)(
  'fails the fresh admission check closed when the head check results %s',
  drivenAdapterIntegrationTests,
  (_, change) =>
    withGithub(async (host) => {
      await expect(freshCheck(host, checkedPull(change))).rejects.toMatchObject({
        operation: 'fresh-admission-check',
      });
    })
);

it.each<[string, Interception]>([
  ['candidate', { issue: (number) => (number === 1 ? { fields: { number: 9 } } : undefined) }],
  ['blocker', { issue: (number) => (number === 2 ? { fields: { url: issueUrl(9) } } : undefined) }],
  ['pull request', checkedPull({ fields: { url: pullUrl(9) } })],
])(
  'fails the fresh admission check closed when GitHub answers for another %s',
  drivenAdapterIntegrationTests,
  (subject, interception) =>
    withGithub(async (host) => {
      await expect(freshCheck(host, interception)).rejects.toMatchObject({
        operation: 'fresh-admission-check',
        cause: { message: `Mismatched admission ${subject}` },
      });
    })
);

it(
  'fails the fresh admission check closed on a blocker of another repository',
  drivenAdapterIntegrationTests,
  () =>
    withGithub(async (host) => {
      const foreign = {
        __typename: 'Issue',
        id: 'I_foreign',
        number: 2,
        state: 'OPEN',
        title: 'Foreign',
        url: 'https://github.com/outside/repository/issues/2',
      } as const;
      const interception: Interception = {
        issue: (number) => (number === 1 ? { fields: { blockedBy: [foreign] } } : undefined),
      };
      await expect(freshCheck(host, interception)).rejects.toMatchObject({
        operation: 'fresh-admission-check',
        cause: { message: 'Unsupported foreign blocker' },
      });
    })
);

it(
  'rejects the admission when the candidate left the WallpaperDB Project since the sync',
  drivenAdapterIntegrationTests,
  () =>
    withGithub(async (host) => {
      const left: Interception = {
        issue: (number) => (number === 1 ? { fields: { projectItems: [] } } : undefined),
      };
      expect(await freshCheck(host, left)).toEqual({
        kind: 'rejected',
        reason: 'Project status must be Planned for admission.',
      });
    })
);

it(
  'counts a stack-merged layer as landed once GitHub reports its stack delivered',
  drivenAdapterIntegrationTests,
  () =>
    withGithub(async (host) => {
      const head = 'c'.repeat(40);
      const stacked = project(host, 'a'.repeat(40));
      stacked.planning.nativePulls[3] = [
        pull(30, head, {
          state: 'MERGED',
          mergeable: 'UNKNOWN',
          baseRefName: 'factory/issue-4',
          mergedAt,
          mergeCommit: { oid: host.base },
        }),
      ];
      const observations = githubObservations(sendTo(host.github.github), () => Effect.succeed([]));
      const landing = async () =>
        (await Effect.runPromise(observations.read())).pullRequests.find(
          (item) => item.number === 30
        )?.landing;

      // The stack has not delivered the layer yet, and the answer is not asked for again at once.
      await host.save({ ...stacked, nativeLandingStacks: [landingStack(head, null)] });
      expect(await landing()).toBeUndefined();
      expect(await landing()).toBeUndefined();
      expect(stackReads(host)).toHaveLength(1);
    })
);

it('remembers that a stack delivered a merged layer', drivenAdapterIntegrationTests, () =>
  withGithub(async (host) => {
    const head = 'c'.repeat(40);
    const stacked = project(host, 'a'.repeat(40));
    stacked.planning.nativePulls[3] = [
      pull(30, head, {
        state: 'MERGED',
        mergeable: 'UNKNOWN',
        baseRefName: 'factory/issue-4',
        mergedAt,
        mergeCommit: { oid: host.base },
      }),
    ];
    await host.save({
      ...stacked,
      nativeLandingStacks: [landingStack(head, mergedAt)],
    });
    const observations = githubObservations(sendTo(host.github.github), () => Effect.succeed([]));

    for (const _ of [1, 2]) {
      const facts = await Effect.runPromise(observations.read());
      expect(facts.pullRequests.find((item) => item.number === 30)).toMatchObject({
        baseBranch: 'factory/issue-4',
        landing: { commit: host.base },
      });
    }
    expect(stackReads(host)).toHaveLength(1);
  })
);

it(
  'readies a dependent on an open blocker pull request the factory published',
  drivenAdapterIntegrationTests,
  () =>
    withGithub(async (host) => {
      const head = publishedHead(host, 'factory/issue-20');
      await host.save({
        planning: {
          issues: [
            issue(1, { body: 'Blocked by: #2', labels: [{ name: 'ready-for-agent' }] }),
            issue(2),
          ],
          nativePulls: { 2: [pull(20, head, { baseRefOid: host.base })] },
        },
      });
      const evidence = await evidenceOf(host, [{ issue: 2, pr: 20, commit: head }])();
      const issues = githubIssues({
        send: sendTo(host.github.github),
        project: host.repository,
        base: host.base,
        synced: () => Effect.succeed(evidence),
      });
      const before = host.github.requests().length;

      const inspected = await Effect.runPromise(issues.inspect(1));

      expect(inspected).toMatchObject({
        open: true,
        projectStatus: 'Planned',
        blockers: [2],
        blockersReady: true,
        prerequisite: { base: head, pullRequest: 20, prBase: 'factory/issue-20' },
      });
      expect(host.github.requests().slice(before)).toEqual([]);
    })
);

it(
  'keeps a dependent blocked on a hand-published open pull request despite a review comment',
  drivenAdapterIntegrationTests,
  () =>
    withGithub(async (host) => {
      const head = publishedHead(host, 'feature/by-hand');
      const reviewed = `Reviewed ${pullUrl(20)} at ${head}`;
      await host.save({
        planning: {
          issues: [
            issue(1, { body: 'Blocked by: #2', labels: [{ name: 'ready-for-agent' }] }),
            // The comment the factory used to accept as prerequisite evidence.
            issue(2, {
              body: reviewed,
              comments: [{ author: { login: 'rafaeltab' }, body: reviewed }],
            }),
          ],
          nativePulls: {
            2: [pull(20, head, { baseRefOid: host.base, headRefName: 'feature/by-hand' })],
          },
        },
      });
      const issues = githubIssues({
        send: sendTo(host.github.github),
        project: host.repository,
        base: host.base,
        synced: syncedEvidence({ host }),
      });

      expect(await Effect.runPromise(issues.inspect(1))).toMatchObject({
        blockers: [2],
        blockersReady: false,
        blockedReason: 'Prerequisite #2 is open without a pull request published by the factory.',
      });
    })
);
