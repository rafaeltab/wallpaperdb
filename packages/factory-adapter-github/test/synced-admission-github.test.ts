import { execFileSync } from 'node:child_process';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { githubIssues, githubObservations, syncedAdmission } from '../src/index.js';
import type { VerifiedPrerequisite } from '../src/index.js';
import { admissionVerdict, prerequisiteVerdict } from '@wallpaperdb/factory-capabilities/admission';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { syncedEvidence } from './fixtures/synced.js';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures';

type Host = Awaited<ReturnType<typeof protocol>>;
const connection = <T>(nodes: T[]) => ({ nodes, pageInfo: { hasNextPage: false } });
const issueUrl = (number: number) => `https://github.com/rafaeltab/wallpaperdb/issues/${number}`;
const pullUrl = (number: number) => `https://github.com/rafaeltab/wallpaperdb/pull/${number}`;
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
  const host = await protocol({ origin: true });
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
            mergedAt: '2026-11-01T00:00:00Z',
            mergeCommit: { oid: host.base },
          }),
        ],
      },
    },
  };
}

const sync = (host: Host) =>
  Effect.runPromise(githubObservations(host.repository, () => Effect.succeed([])).read());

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

// The trace file exists once the first controlled command has run.
const githubCalls = async (host: Host) =>
  (await host.calls().catch(() => [])).filter(({ binary }) => binary === 'gh');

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
        const before = (await githubCalls(host)).length;
        const admission = syncedAdmission({
          project: host.repository,
          facts: Effect.succeed({ complete: false }),
          published: Effect.succeed(published),
          ci: Effect.succeed({ ignored: [], failures: [], managedRebases: [] }),
          now: Effect.succeed(0),
        });
        const facts = await Effect.runPromise(
          githubObservations(host.repository, () => Effect.succeed([]), admission.evaluate).read()
        );
        return { facts, requests: (await githubCalls(host)).slice(before) };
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
      expect(large.requests).toHaveLength(small.requests.length);
      for (const { args } of large.requests) {
        expect(args.slice(0, 2)).toEqual(['api', 'graphql']);
        expect(args.join(' ')).not.toMatch(/repository\([^)]*\) \{ issue\(number:/);
      }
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
      const issues = githubIssues({
        project: host.repository,
        base: host.base,
        prerequisites: [],
        synced: () => Effect.succeed(evidence),
      });
      const check = async () => {
        const before = (await githubCalls(host)).length;
        const decision = await Effect.runPromise(
          issues.checkAdmission?.(1) ?? Effect.die('Missing fresh admission check')
        );
        return { decision, requests: (await githubCalls(host)).slice(before) };
      };

      const unchanged = await check();
      expect(unchanged.decision).toEqual({ kind: 'admitted' });
      expect(unchanged.requests).toHaveLength(1);
      const [request] = unchanged.requests;
      for (const alias of [
        'i1:issue(number:1)',
        'i2:issue(number:2)',
        'i3:issue(number:3)',
        'p20:pullRequest(number:20)',
        'p30:pullRequest(number:30)',
      ])
        expect(request?.args.join(' ')).toContain(alias);

      // A new comment and an unrelated label change nothing the admission rules read.
      const relabelled = project(host, head);
      relabelled.planning.issues[0] = issue(1, {
        body: 'Blocked by: #2\nBlocked by: #3',
        labels: [{ name: 'ready-for-agent' }, { name: 'documentation' }],
        comments: [{ author: { login: 'rafaeltab' }, body: 'An unrelated remark' }],
      });
      await host.save(relabelled);
      expect((await check()).decision).toEqual({ kind: 'admitted' });

      // The head's check results are part of that same request.
      expect(request?.args.join(' ')).toMatch(
        /p20:pullRequest\(number:20\) \{[^}]*headRefOid commits\(last:1\) \{ nodes \{ commit \{ oid statusCheckRollup/
      );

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
        project: host.repository,
        base: host.base,
        prerequisites: [],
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
          mergedAt: '2026-11-01T00:00:00Z',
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
        project: host.repository,
        base: host.base,
        prerequisites: [],
        synced: () => Effect.succeed(evidence),
        read: () => Promise.reject(new Error('GitHub is unreachable')),
      });

      await expect(
        Effect.runPromise(issues.checkAdmission?.(1) ?? Effect.die('Missing check'))
      ).rejects.toMatchObject({ operation: 'fresh-admission-check' });
    })
);

it.each([
  [
    'are incomplete',
    (commit: FixtureCommit) => ({
      ...commit,
      statusCheckRollup: {
        ...commit.statusCheckRollup,
        contexts: { ...commit.statusCheckRollup.contexts, pageInfo: { hasNextPage: true } },
      },
    }),
  ],
  ['belong to another commit', (commit: FixtureCommit) => ({ ...commit, oid: 'f'.repeat(40) })],
] as const)(
  'fails the fresh admission check closed when the head check results %s',
  drivenAdapterIntegrationTests,
  (_, change) =>
    withGithub(async (host) => {
      const head = 'a'.repeat(40);
      await host.save(project(host, head));
      const evidence = await evidenceOf(host, [{ issue: 2, pr: 20, commit: head }])();
      const issues = githubIssues({
        project: host.repository,
        base: host.base,
        prerequisites: [],
        synced: () => Effect.succeed(evidence),
      });
      const unreadable = project(host, head);
      unreadable.planning.nativePulls[2] = [withRollup(pull(20, head), change)];
      await host.save(unreadable);

      await expect(
        Effect.runPromise(issues.checkAdmission?.(1) ?? Effect.die('Missing check'))
      ).rejects.toMatchObject({ operation: 'fresh-admission-check' });
    })
);

it.each([
  ['candidate', { i1: { number: 9 } }],
  ['blocker', { i2: { url: issueUrl(9) } }],
  ['pull request', { p20: { url: pullUrl(9) } }],
] as const)(
  'fails the fresh admission check closed when GitHub answers for another %s',
  drivenAdapterIntegrationTests,
  (subject, mismatch) =>
    withGithub(async (host) => {
      const head = 'a'.repeat(40);
      await host.save(project(host, head));
      const evidence = await evidenceOf(host, [{ issue: 2, pr: 20, commit: head }])();
      const answered: Record<string, Record<string, unknown>> = {
        i1: {
          number: 1,
          url: issueUrl(1),
          state: 'OPEN',
          body: 'Blocked by: #2\nBlocked by: #3',
          author: { login: 'rafaeltab' },
          labels: connection([{ name: 'ready-for-agent' }]),
          projectItems: connection([]),
          blockedBy: connection([]),
        },
        i2: { number: 2, url: issueUrl(2), state: 'OPEN' },
        i3: { number: 3, url: issueUrl(3), state: 'CLOSED' },
        p20: {
          number: 20,
          url: pullUrl(20),
          state: 'OPEN',
          headRefOid: head,
          commits: pull(20, head).commits,
        },
        p30: {
          number: 30,
          url: pullUrl(30),
          state: 'MERGED',
          headRefOid: 'c'.repeat(40),
          commits: pull(30, 'c'.repeat(40)).commits,
        },
      };
      for (const [alias, fields] of Object.entries(mismatch))
        answered[alias] = { ...answered[alias], ...fields };
      const issues = githubIssues({
        project: host.repository,
        base: host.base,
        prerequisites: [],
        synced: () => Effect.succeed(evidence),
        read: () => Promise.resolve({ data: { repository: answered } }),
      });

      await expect(
        Effect.runPromise(issues.checkAdmission?.(1) ?? Effect.die('Missing check'))
      ).rejects.toMatchObject({
        operation: 'fresh-admission-check',
        cause: { message: `Mismatched admission ${subject}` },
      });
    })
);

it(
  'rejects the admission when the candidate left the WallpaperDB Project since the sync',
  drivenAdapterIntegrationTests,
  () =>
    withGithub(async (host) => {
      const head = 'a'.repeat(40);
      await host.save(project(host, head));
      const evidence = await evidenceOf(host, [{ issue: 2, pr: 20, commit: head }])();
      const issues = githubIssues({
        project: host.repository,
        base: host.base,
        prerequisites: [],
        synced: () => Effect.succeed(evidence),
        read: () =>
          Promise.resolve({
            data: {
              repository: {
                i1: {
                  number: 1,
                  url: issueUrl(1),
                  state: 'OPEN',
                  body: 'Blocked by: #2\nBlocked by: #3',
                  author: { login: 'rafaeltab' },
                  labels: connection([{ name: 'ready-for-agent' }]),
                  projectItems: connection([]),
                  blockedBy: connection([]),
                },
                i2: { number: 2, url: issueUrl(2), state: 'OPEN' },
                i3: { number: 3, url: issueUrl(3), state: 'CLOSED' },
                p20: {
                  number: 20,
                  url: pullUrl(20),
                  state: 'OPEN',
                  headRefOid: head,
                  commits: pull(20, head).commits,
                },
                p30: {
                  number: 30,
                  url: pullUrl(30),
                  state: 'MERGED',
                  headRefOid: 'c'.repeat(40),
                  commits: pull(30, 'c'.repeat(40)).commits,
                },
              },
            },
          }),
      });

      expect(
        await Effect.runPromise(issues.checkAdmission?.(1) ?? Effect.die('Missing check'))
      ).toEqual({ kind: 'rejected', reason: 'Project status must be Planned for admission.' });
    })
);

it(
  'counts a stack-merged layer as landed once GitHub reports its stack delivered',
  drivenAdapterIntegrationTests,
  () =>
    withGithub(async (host) => {
      const head = 'c'.repeat(40);
      const mergedAt = '2026-11-01T00:00:00Z';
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
      const stack = (merged_at: string | null) => ({
        number: 5,
        base: { ref: 'main' },
        pull_requests: [
          { number: 30, state: merged_at ? 'closed' : 'open', merged_at, head: { sha: head } },
        ],
      });
      const stackReads = async () =>
        (await githubCalls(host)).filter(({ args }) => args.join(' ').includes('/stacks?')).length;
      const observations = githubObservations(host.repository, () => Effect.succeed([]));
      const landing = async () =>
        (await Effect.runPromise(observations.read())).pullRequests.find(
          (item) => item.number === 30
        )?.landing;

      // The stack has not delivered the layer yet, and the answer is not asked for again at once.
      await host.save({ ...stacked, nativeLandingStacks: [stack(null)] });
      expect(await landing()).toBeUndefined();
      expect(await landing()).toBeUndefined();
      expect(await stackReads()).toBe(1);
    })
);

it('remembers that a stack delivered a merged layer', drivenAdapterIntegrationTests, () =>
  withGithub(async (host) => {
    const head = 'c'.repeat(40);
    const mergedAt = '2026-11-01T00:00:00Z';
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
      nativeLandingStacks: [
        {
          number: 5,
          base: { ref: 'main' },
          pull_requests: [
            { number: 30, state: 'closed', merged_at: mergedAt, head: { sha: head } },
          ],
        },
      ],
    });
    const observations = githubObservations(host.repository, () => Effect.succeed([]));

    for (const _ of [1, 2]) {
      const facts = await Effect.runPromise(observations.read());
      expect(facts.pullRequests.find((item) => item.number === 30)).toMatchObject({
        baseBranch: 'factory/issue-4',
        landing: { commit: host.base },
      });
    }
    expect(
      (await githubCalls(host)).filter(({ args }) => args.join(' ').includes('/stacks?'))
    ).toHaveLength(1);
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
      const issues = githubIssues({
        project: host.repository,
        base: host.base,
        prerequisites: [],
        synced: syncedEvidence({
          project: host.repository,
          published: Effect.succeed([{ issue: 2, pr: 20, commit: head }]),
        }),
      });
      const before = (await githubCalls(host)).length;

      const inspected = await Effect.runPromise(issues.inspect(1));

      expect(inspected).toMatchObject({
        open: true,
        projectStatus: 'Planned',
        blockers: [2],
        blockersReady: true,
        prerequisite: { base: head, pullRequest: 20, prBase: 'factory/issue-20' },
      });
      // Inspection decides from the sync it was given: nothing asks about the issue or its blocker.
      expect(
        (await githubCalls(host)).slice(before).filter(({ args }) => args[0] !== 'api')
      ).toEqual([]);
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
        project: host.repository,
        base: host.base,
        prerequisites: [],
        synced: syncedEvidence({ project: host.repository }),
      });

      expect(await Effect.runPromise(issues.inspect(1))).toMatchObject({
        blockers: [2],
        blockersReady: false,
        blockedReason: 'Prerequisite #2 is open without a pull request published by the factory.',
      });
    })
);
