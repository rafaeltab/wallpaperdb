import { Time } from '@wallpaperdb/factory-capabilities/job';
import {
  type CollectedObservation,
  LocalSnapshot,
  ObservationSource,
  ObservationStore,
  Observations,
  ObservationsLive,
} from '@wallpaperdb/factory-capabilities/observe';
import {
  controlledObservations,
  drivenAdapterIntegrationTests,
  protocol,
  sendTo,
} from '@wallpaperdb/factory-test-fixtures';
import type { GitHub, Issue, IssueReference, SelectedPullRequest } from '@wallpaperdb/github-sdk';
import {
  type GitHubTester,
  type NewIssue,
  type NewPullRequest,
  sdkDriver,
} from '@wallpaperdb/github-tester';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { expect, it, vi } from 'vitest';
import { githubObservations, githubPlanning } from '../src/index.js';
import {
  type Host,
  type Interception,
  intercepted,
  missing,
  type Selected,
  withSimulatedGitHub,
} from './fixtures/github-reads.js';
import { syncedEvidence } from './fixtures/synced.js';

const now = '2026-11-13T12:00:00Z';
const head = 'a'.repeat(40);
const pullRequestUrl = (number: number) =>
  `https://github.com/rafaeltab/wallpaperdb/pull/${number}`;

function addIssue(github: GitHubTester, issue: NewIssue = {}) {
  const number = github.createIssue({ title: 'Complete requirements', ...issue });
  github.addProjectItem(number);
  return number;
}

function addPullRequest(github: GitHubTester, pullRequest: Partial<NewPullRequest> = {}) {
  const number = github.createPullRequest({
    headRefName: `branch-${pullRequest.number ?? 'of-the-pull-request'}`,
    ...pullRequest,
  });
  github.addProjectItem(number);
  return number;
}

async function withGitHub(work: (github: GitHubTester) => Promise<void>) {
  await withSimulatedGitHub(now, work);
}

function observe(
  github: GitHub,
  {
    admitted = [],
    evaluate,
    ...options
  }: {
    admitted?: readonly number[];
    evaluate?: Parameters<typeof githubObservations>[2];
    readIssues?: boolean;
    readPullRequests?: boolean;
  } = {}
) {
  return githubObservations(sendTo(github), () => Effect.succeed(admitted), evaluate, options);
}

const factsOf = (github: GitHub, options?: Parameters<typeof observe>[1]) =>
  Effect.runPromise(observe(github, options).read());

/** Runs one sync and keeps every observation it publishes, whether it succeeds or not. */
function published(github: GitHub, options?: Parameters<typeof observe>[1]) {
  const events: CollectedObservation[] = [];
  const sync = Effect.runPromise(
    observe(github, options).read((item) =>
      Effect.sync(() => {
        events.push(item);
      })
    )
  );
  return { events, sync };
}

/** The batched reads one sync sends. */
function recordingSelections(github: GitHubTester, interception: Interception = {}) {
  const selections: Selected[] = [];
  return {
    selections,
    github: intercepted(github.github, {
      ...interception,
      beforeSelection: (selected) => {
        selections.push(selected);
        return interception.beforeSelection?.(selected);
      },
    }),
  };
}

function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open: () => open() };
}

const job: Parameters<typeof githubPlanning>[1] = {
  retry: () => Effect.die('Unexpected fresh retry in this fixture'),
  readPublication: () => Effect.succeed(undefined),
  status: () => Effect.succeed({ kind: 'empty' }),
  start: () => Effect.succeed({ kind: 'rejected' }),
  resume: () => Effect.succeed({ kind: 'rejected' }),
  cancel: () => Effect.succeed({ kind: 'rejected' }),
};

const plannerInput = (host: Host) =>
  Effect.runPromise(
    githubPlanning(
      {
        project: host.repository,
        base: host.base,
        send: sendTo(host.github.github),
        synced: syncedEvidence({ host }),
      },
      job
    ).read()
  );

async function withHost(work: (host: Host) => Promise<void>) {
  const host = await protocol({ github: { driver: sdkDriver(), now: Date.parse(now) } });
  try {
    await work(host);
  } finally {
    await host.cleanup();
  }
}

it(
  'retains native merged PRs, open PRs without issues and project fields in fresh planner input',
  drivenAdapterIntegrationTests,
  async () =>
    withHost(async (host) => {
      const { github } = host;
      const issue = addIssue(github, { labels: ['ready-for-agent'] });
      github.setProjectFieldValue(issue, 'Status', 'Planned');
      github.setProjectFieldValue(issue, 'Priority', 'P2');
      github.setProjectFieldValue(issue, 'Size', 'M');
      const merged = github.createPullRequest({ headRefName: 'merged', closingIssues: [issue] });
      github.mergePullRequest(merged);
      github.updateIssue(issue, { state: 'OPEN' });
      const open = addPullRequest(github);

      const facts = await Effect.runPromise(
        githubObservations(sendTo(host.github.github), () => Effect.succeed([])).read()
      );

      expect(facts.issues).toMatchObject([
        {
          projectStatus: 'Planned',
          projectPriority: 'P2',
          projectSize: 'M',
          pullRequests: [merged],
        },
      ]);
      expect(facts.pullRequests.find(({ number }) => number === merged)).toMatchObject({
        state: 'MERGED',
        linkedIssues: [issue],
      });
      expect(facts.pullRequests.find(({ number }) => number === open)).toMatchObject({
        state: 'OPEN',
        linkedIssues: [],
        crossReferencedIssues: [],
      });
      expect((await plannerInput(host)).issues[0]?.metadata).toMatchObject({
        projectPriority: 'P2',
        projectSize: 'M',
        pullRequests: [{ number: merged, state: 'MERGED' }],
      });
    })
);

it(
  'preserves last-known facts on partial metadata and refuses a fresh planner result',
  drivenAdapterIntegrationTests,
  async () =>
    withHost(async (host) => {
      const issue = addIssue(host.github, { labels: ['ready-for-agent'] });
      let observedAt = 10;
      const store = controlledObservations();
      const source = githubObservations(sendTo(host.github.github), () => Effect.succeed([]));
      const runtime = ManagedRuntime.make(
        ObservationsLive.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(Time, { now: () => Effect.succeed(observedAt) }),
              Layer.succeed(ObservationStore, store),
              Layer.succeed(ObservationSource, source),
              Layer.succeed(LocalSnapshot, {
                read: () =>
                  Effect.succeed({
                    state: {
                      revision: 0,
                      concurrency: 1,
                      allowance: 1,
                      paused: true,
                      admissions: [],
                    },
                    entries: [],
                  }),
              })
            )
          )
        )
      );
      try {
        const observer = await runtime.runPromise(Observations);
        await runtime.runPromise(observer.refresh());
        expect(await runtime.runPromise(observer.snapshot())).toMatchObject({
          state: 'current',
          observedAt: 10,
          facts: { issues: [{ number: issue }] },
        });
        observedAt = 20;
        // GitHub answers no more than 100 labels, so the issue is incomplete.
        host.github.updateIssue(issue, {
          labels: Array.from({ length: 101 }, (_, index) => `label-${index}`),
        });
        await runtime.runPromise(observer.refresh());
        expect(await runtime.runPromise(observer.snapshot())).toMatchObject({
          state: 'error',
          observedAt: 10,
          failedAt: 20,
          facts: { issues: [{ number: issue }] },
        });
        await expect(plannerInput(host)).rejects.toMatchObject({ _tag: 'Unavailable' });
      } finally {
        await runtime.dispose();
      }
    })
);

const foreignIssue: IssueReference = {
  __typename: 'Issue',
  id: 'I_other_repository',
  number: 2,
  state: 'OPEN',
  title: 'Issue of another repository',
  url: 'https://github.com/rafaeltab/other-repo/issues/2',
};

it.each<[string, Partial<Issue>]>([
  ['parent', { parent: foreignIssue }],
  ['blocker', { blockedBy: [foreignIssue] }],
])(
  'rejects a foreign native %s without remapping its number to this repository',
  drivenAdapterIntegrationTests,
  async (_relation, fields) =>
    withGitHub(async (github) => {
      const issue = addIssue(github);
      const { events, sync } = published(intercepted(github.github, { issue: () => ({ fields }) }));
      await expect(sync).rejects.toMatchObject({ _tag: 'Unavailable' });
      expect(events).toEqual([
        { kind: 'failure', key: `issue:${issue}`, error: 'github-observations' },
      ]);
    })
);

it('observes the parent of a non-ready indexed issue', drivenAdapterIntegrationTests, async () =>
  withGitHub(async (github) => {
    const parent = addIssue(github);
    const issue = addIssue(github);
    github.setIssueParent(issue, parent);
    const { issues } = await factsOf(github.github);
    expect(issues.find(({ number }) => number === issue)).toMatchObject({
      candidate: false,
      nativeParent: parent,
      parents: [parent],
    });
  })
);

it(
  'collects comparison-bound PR titles, drafts, mergeability, checks and reviewer identities',
  drivenAdapterIntegrationTests,
  async () =>
    withGitHub(async (github) => {
      github.setLabel('backend', { color: 'abcdef' });
      const number = addPullRequest(github, {
        headRefOid: head,
        title: 'Public v2 board',
        isDraft: true,
        mergeable: 'CONFLICTING',
        labels: ['backend'],
      });
      github.requestReview(number, 'reviewer');
      for (const [name, conclusion] of [
        ['typecheck', 'SUCCESS'],
        ['integration', 'TIMED_OUT'],
        ['docs', 'SKIPPED'],
        ['advisory', 'NEUTRAL'],
      ] as const) {
        github.startCheck(head, name);
        github.completeCheck(head, name, { conclusion });
      }
      github.startCheck(head, 'browser', { status: 'QUEUED' });
      github.setCommitStatus(head, 'deploy/preview', {
        state: 'PENDING',
        targetUrl: 'https://github.com/check/4',
      });
      github.requireCheck('main', 'typecheck');

      const { pullRequests } = await factsOf(github.github);

      expect(pullRequests[0]).toMatchObject({
        title: 'Public v2 board',
        draft: true,
        mergeability: 'CONFLICTING',
        labelDetails: [{ name: 'backend', color: 'abcdef' }],
        checkRuns: [
          { name: 'typecheck', state: 'passed', head, requirement: 'required' },
          { name: 'integration', state: 'failed', requirement: 'optional' },
          { name: 'docs', state: 'skipped' },
          { name: 'advisory', state: 'neutral' },
          { name: 'browser', state: 'queued' },
          { name: 'deploy/preview', url: 'https://github.com/check/4', state: 'running' },
        ],
        reviewers: [{ user: { login: 'reviewer' }, state: 'requested', head: null }],
      });
    })
);

type CheckContext = NonNullable<SelectedPullRequest['statusCheckRollup']>['contexts'][number];

const unfamiliarCheck = (id: string, reported: Partial<CheckContext>) =>
  ({
    __typename: 'CheckRun',
    id,
    name: id,
    status: 'COMPLETED',
    conclusion: null,
    detailsUrl: null,
    startedAt: null,
    completedAt: null,
    ...reported,
  }) as CheckContext;

it(
  'reports checks in a state it does not know and checks GitHub no longer has as unknown',
  drivenAdapterIntegrationTests,
  async () =>
    withGitHub(async (github) => {
      addPullRequest(github, { headRefOid: head });
      const statusCheckRollup = {
        commit: { oid: head },
        state: 'NEWLY_ADDED',
        contexts: [
          unfamiliarCheck('conclusion', { conclusion: 'NEWLY_ADDED' }),
          unfamiliarCheck('status', { status: 'NEWLY_ADDED' }),
        ],
      };
      const { pullRequests } = await factsOf(
        intercepted(github.github, { pullRequest: () => ({ fields: { statusCheckRollup } }) })
      );
      expect(pullRequests[0]).toMatchObject({
        ci: 'UNKNOWN',
        checkRuns: [
          { name: 'conclusion', state: 'unknown', requirement: 'unknown' },
          { name: 'status', state: 'unknown', requirement: 'unknown' },
        ],
      });
    })
);

it(
  'indexes non-ready open issues locally from project metadata',
  drivenAdapterIntegrationTests,
  async () =>
    withGitHub(async (github) => {
      const number = addIssue(github);
      expect((await factsOf(github.github)).issues).toMatchObject([
        { number, candidate: false, title: 'Complete requirements' },
      ]);
      expect(github.requests().map(({ operation }) => operation)).toEqual([
        'readProjectIndex',
        'selectIssuesAndPullRequests',
        'selectIssuesAndPullRequests',
      ]);
    })
);

it(
  'collects the checks and reviews of a PR two issues share once',
  drivenAdapterIntegrationTests,
  async () =>
    withGitHub(async (github) => {
      const issues = [addIssue(github), addIssue(github)];
      const shared = addPullRequest(github, {
        title: 'Shared prerequisite',
        closingIssues: issues,
      });
      github.mergePullRequest(shared);
      for (const issue of issues) github.updateIssue(issue, { state: 'OPEN' });
      const recorded = recordingSelections(github);

      const facts = await factsOf(recorded.github);

      expect(facts.pullRequests).toMatchObject([
        { number: shared, state: 'MERGED', linkedIssues: issues, title: 'Shared prerequisite' },
      ]);
      expect(
        recorded.selections.filter(
          ({ pullRequests: { numbers, fields } }) =>
            numbers.includes(shared) && fields.includes('reviews')
        )
      ).toHaveLength(1);
    })
);

it(
  'reports incomplete reviewer identities when GitHub requests review from a team',
  drivenAdapterIntegrationTests,
  async () =>
    withGitHub(async (github) => {
      addPullRequest(github);
      const reviewRequests = [{ requestedReviewer: { __typename: 'Team' } }];
      const { pullRequests } = await factsOf(
        intercepted(github.github, { pullRequest: () => ({ fields: { reviewRequests } }) })
      );
      expect(pullRequests[0]).toMatchObject({ reviewers: [], reviewersComplete: false });
    })
);

it(
  'retains exact approval evidence when some reviewer identities are unavailable',
  drivenAdapterIntegrationTests,
  async () =>
    withGitHub(async (github) => {
      const number = addPullRequest(github, { headRefOid: head, reviewDecision: 'APPROVED' });
      github.requestReview(number, 'requested');
      const reviews = [
        { author: null, commit: { oid: head }, state: 'APPROVED' as const, submittedAt: now },
      ];
      const { pullRequests } = await factsOf(
        intercepted(github.github, { pullRequest: () => ({ fields: { reviews } }) })
      );
      expect(pullRequests[0]).toMatchObject({
        review: 'APPROVED',
        reviewersComplete: false,
        reviewers: [{ user: { login: 'requested' }, state: 'requested', head: null }],
      });
    })
);

it(
  'translates the chosen Project options with their rank',
  drivenAdapterIntegrationTests,
  async () =>
    withGitHub(async (github) => {
      const issue = addIssue(github);
      github.setProjectFieldValue(issue, 'Status', 'Planned');
      github.setProjectFieldValue(issue, 'Priority', 'P2');
      github.setProjectFieldValue(issue, 'Size', 'M');
      const project = await github.github.readProject();
      const { issues } = await factsOf(github.github);
      expect(issues[0]?.projectDetails).toEqual({
        projectId: project.ok && project.value.id,
        status: { id: expect.any(String), name: 'Planned', rank: null },
        priority: { id: expect.any(String), name: 'P2', rank: 2 },
        size: { id: expect.any(String), name: 'M', rank: 2 },
      });
    })
);

it('reports that an issue has no Project membership', drivenAdapterIntegrationTests, async () =>
  withGitHub(async (github) => {
    const issue = github.createIssue();
    const { issues } = await factsOf(github.github, { admitted: [issue] });
    expect(issues).toMatchObject([
      {
        number: issue,
        onProject: false,
        projectDetails: { projectId: null, status: null, priority: null, size: null },
      },
    ]);
  })
);

it(
  'leaves the details of another Project of the issue out',
  drivenAdapterIntegrationTests,
  async () =>
    withGitHub(async (github) => {
      const number = addIssue(github);
      github.setProjectFieldValue(number, 'Status', 'Planned');
      const read = await github.github.readIssue(number);
      if (!read.ok) throw new Error('Missing issue');
      const projectItems = read.value.projectItems.map((item) => ({
        ...item,
        project: { ...item.project, owner: { ...item.project.owner, login: 'other-owner' } },
      }));
      const { issues } = await factsOf(
        intercepted(github.github, { issue: () => ({ fields: { projectItems } }) })
      );
      expect(issues).toMatchObject([
        { onProject: false, projectStatus: null, projectDetails: undefined },
      ]);
    })
);

it(
  'retains submitted reviews while applying approvals and checks only to the current head',
  drivenAdapterIntegrationTests,
  async () =>
    withGitHub(async (github) => {
      const states = [
        ['APPROVED', 'approved'],
        ['CHANGES_REQUESTED', 'changes-requested'],
        ['DISMISSED', 'dismissed'],
        ['COMMENTED', 'commented'],
      ] as const;
      const reviewed = (headRefName: string, headRefOid: string) => {
        const number = addPullRequest(github, {
          headRefName,
          headRefOid,
          reviewDecision: 'APPROVED',
        });
        for (const [index, [state]] of states.entries())
          github.addReview(number, { author: `reviewer-${index}`, state });
        github.startCheck(headRefOid, 'CI');
        github.completeCheck(headRefOid, 'CI');
        return number;
      };
      const previous = 'c'.repeat(40);
      const current = reviewed('current', head);
      const moved = reviewed('moved', previous);
      const next = github.pushCommit('moved');

      const { pullRequests } = await factsOf(github.github);

      const reviewers = (reviewedHead: string) =>
        states.map(([, state], index) => ({
          user: { login: `reviewer-${index}` },
          state,
          submittedAt: now,
          head: reviewedHead,
        }));
      expect(pullRequests.find(({ number }) => number === current)).toMatchObject({
        evidenceHead: head,
        review: 'APPROVED',
        ci: 'SUCCESS',
        checkRuns: [{ name: 'CI', state: 'passed', head }],
        reviewersComplete: true,
        reviewers: reviewers(head),
      });
      const stale = pullRequests.find(({ number }) => number === moved);
      expect(stale).toMatchObject({
        evidenceHead: next,
        review: 'UNKNOWN',
        ci: 'UNKNOWN',
        reviewersComplete: true,
        reviewers: reviewers(previous),
      });
      expect(stale?.checkRuns).toBeUndefined();
    })
);

it(
  'ignores a check rollup of another commit than the head',
  drivenAdapterIntegrationTests,
  async () =>
    withGitHub(async (github) => {
      addPullRequest(github, { headRefOid: head });
      const statusCheckRollup = {
        commit: { oid: 'c'.repeat(40) },
        state: 'SUCCESS',
        contexts: [unfamiliarCheck('CI', { conclusion: 'SUCCESS' })],
      };
      const { pullRequests } = await factsOf(
        intercepted(github.github, { pullRequest: () => ({ fields: { statusCheckRollup } }) })
      );
      expect(pullRequests[0]).toMatchObject({ ci: 'UNKNOWN' });
      expect(pullRequests[0]?.checkRuns).toBeUndefined();
    })
);

it.each(['verified', 'wrong merge base', 'diverged', 'ambiguous'])(
  'records only a verified open PR base (%s)',
  drivenAdapterIntegrationTests,
  async (situation) =>
    withGitHub(async (github) => {
      const base = addPullRequest(github, { headRefName: 'parent', headRefOid: head });
      if (situation !== 'diverged') github.forceMoveBranch('tip', head);
      github.pushCommit('tip');
      const tip = addPullRequest(github, { headRefName: 'tip', baseRefName: 'parent' });
      if (situation === 'ambiguous')
        addPullRequest(github, { headRefName: 'parent', baseRefName: 'maintenance' });
      const readCommitRelation: GitHub['readCommitRelation'] = async (...read) => {
        const result = await github.github.readCommitRelation(...read);
        return result.ok && situation === 'wrong merge base'
          ? { ...result, value: { ...result.value, merge_base_commit: { sha: 'b'.repeat(40) } } }
          : result;
      };

      const facts = await factsOf({ ...github.github, readCommitRelation });

      expect(facts.verifiedPrBases).toEqual(situation === 'verified' ? [{ base, tip }] : []);
      expect(
        github.requests().filter(({ operation }) => operation === 'readCommitRelation')
      ).toHaveLength(situation === 'ambiguous' ? 0 : 1);
    })
);

it(
  'collects local closing issue context while ignoring foreign repository references',
  drivenAdapterIntegrationTests,
  async () =>
    withGitHub(async (github) => {
      const issue = github.createIssue();
      addPullRequest(github, { closingIssues: [issue] });
      const local = await github.github.readIssue(issue);
      if (!local.ok) throw new Error('Missing issue');
      const closingIssuesReferences = [
        { ...foreignIssue, number: issue, url: local.value.url },
        { ...foreignIssue, number: 9999 },
      ];
      const recorded = recordingSelections(github, {
        pullRequest: () => ({ fields: { closingIssuesReferences } }),
      });
      const { pullRequests } = await factsOf(recorded.github);
      expect(pullRequests[0]?.linkedIssues).toEqual([issue]);
      const named = recorded.selections.flatMap(({ issues }) => issues.numbers);
      expect(new Set(named)).toEqual(new Set([issue]));
    })
);

it(
  'rejects contradictory related-PR evidence before publishing an issue as complete',
  drivenAdapterIntegrationTests,
  async () =>
    withGitHub(async (github) => {
      const issue = addIssue(github);
      const related = github.createPullRequest({ headRefName: 'related', closingIssues: [issue] });
      const read = await github.github.readIssue(issue);
      if (!read.ok) throw new Error('Missing issue');
      const { closedByPullRequestsReferences } = read.value;
      github.closePullRequest(related);
      const { events, sync } = published(
        intercepted(github.github, {
          issue: () => ({ fields: { closedByPullRequestsReferences } }),
        })
      );
      await expect(sync).rejects.toMatchObject({ operation: 'github-observations' });
      expect(events.filter((item) => item.kind === 'issue')).toEqual([]);
      expect(events).toContainEqual({
        kind: 'failure',
        key: `issue:${issue}`,
        error: 'github-observations',
      });
    })
);

/** An issue on the Project and a closed pull request that closes it. */
function closedAssociation(github: GitHubTester, link: 'closingIssues' | 'mentionedIssues') {
  const issue = addIssue(github);
  const related = github.createPullRequest({ headRefName: 'related', [link]: [issue] });
  github.closePullRequest(related);
  return { issue, related };
}

it.each([false, true])(
  'preserves valid associations when a related PR is also indexed: %s',
  drivenAdapterIntegrationTests,
  async (indexed) =>
    withGitHub(async (github) => {
      const { issue, related } = closedAssociation(github, 'closingIssues');
      if (indexed) github.addProjectItem(related);
      const { events, sync } = published(github.github);
      await sync;
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: 'issue',
          value: expect.objectContaining({ number: issue, pullRequests: [related] }),
        })
      );
      expect(events.filter((item) => item.kind === 'failure')).toEqual([]);
    })
);

it.each(['issue', 'pull'] as const)(
  'reports failed %s hydration per item and preserves independent successes',
  drivenAdapterIntegrationTests,
  async (kind) =>
    withGitHub(async (github) => {
      const issues = [addIssue(github), addIssue(github)];
      const pullRequests = [
        addPullRequest(github, { headRefName: 'first' }),
        addPullRequest(github, { headRefName: 'second' }),
      ];
      const [refused] = kind === 'issue' ? issues : pullRequests;
      const change = (number: number) => (number === refused ? missing : undefined);
      const { events, sync } = published(
        intercepted(github.github, { issue: change, pullRequest: change })
      );
      await expect(sync).rejects.toMatchObject({ operation: 'github-observations' });
      expect(events.filter((item) => item.kind === 'failure')).toEqual([
        { kind: 'failure', key: `${kind}:${refused}`, error: 'github-observations' },
      ]);
      const observed = events.flatMap((item) =>
        item.kind === 'failure' ? [] : [item.value.number]
      );
      expect(observed.sort()).toEqual(
        [...issues, ...pullRequests].filter((number) => number !== refused)
      );
    })
);

it(
  'reports every item of a batch GitHub refuses and reads the other batches',
  drivenAdapterIntegrationTests,
  async () =>
    withGitHub(async (github) => {
      const issues = [addIssue(github), addIssue(github)];
      const pullRequest = addPullRequest(github);
      const { events, sync } = published(
        intercepted(github.github, {
          beforeSelection: ({ issues: { numbers } }) => {
            if (numbers.length > 0) github.failNextRequest({ kind: 'http-status', status: 502 });
          },
        })
      );
      await expect(sync).rejects.toMatchObject({ operation: 'github-observations' });
      expect(events.filter((item) => item.kind === 'failure')).toEqual(
        issues.map((number) => ({
          kind: 'failure',
          key: `issue:${number}`,
          error: 'github-observations',
        }))
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: 'pull',
          value: expect.objectContaining({ number: pullRequest }),
        })
      );
    })
);

it(
  'publishes a readable issue when PR access is denied and a different issue fails',
  drivenAdapterIntegrationTests,
  async () =>
    withGitHub(async (github) => {
      const { issue } = closedAssociation(github, 'closingIssues');
      const refused = addIssue(github);
      const recorded = recordingSelections(github, {
        issue: (number) => (number === refused ? missing : undefined),
      });
      const { events, sync } = published(recorded.github, { readPullRequests: false });
      await expect(sync).rejects.toMatchObject({ operation: 'github-observations' });
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: 'issue',
          pullRequestsUnobserved: true,
          value: expect.objectContaining({ number: issue, pullRequests: [] }),
        })
      );
      expect(events).toContainEqual({
        kind: 'failure',
        key: `issue:${refused}`,
        error: 'github-observations',
      });
      const asked = recorded.selections.flatMap(({ issues }) => issues.fields);
      expect(asked).not.toContain('closedByPullRequestsReferences');
      expect(asked).not.toContain('timelineItems');
      expect(recorded.selections.flatMap(({ pullRequests }) => pullRequests.numbers)).toEqual([]);
    })
);

it(
  'observes pull requests without asking for issues when issue access is denied',
  drivenAdapterIntegrationTests,
  async () =>
    withGitHub(async (github) => {
      const issue = addIssue(github);
      const number = addPullRequest(github, { closingIssues: [issue] });
      const recorded = recordingSelections(github);
      const facts = await factsOf(recorded.github, { readIssues: false });
      expect(facts).toMatchObject({
        unobserved: 'issues',
        issues: [],
        pullRequests: [{ number, linkedIssues: [] }],
      });
      const asked = recorded.selections.flatMap(({ pullRequests }) => pullRequests.fields);
      expect(asked).not.toContain('closingIssuesReferences');
      expect(recorded.selections.flatMap(({ issues }) => issues.numbers)).toEqual([]);
    })
);

it(
  'publishes a consistently associated issue while related PR runtime hydration remains blocked',
  drivenAdapterIntegrationTests,
  async () =>
    withGitHub(async (github) => {
      const { issue, related } = closedAssociation(github, 'closingIssues');
      const blocked = gate();
      const released = gate();
      const { events, sync } = published(
        intercepted(github.github, {
          beforeSelection: async ({ pullRequests }) => {
            if (!pullRequests.fields.includes('reviewDecision')) return;
            blocked.open();
            await released.opened;
          },
        })
      );
      try {
        await blocked.opened;
        await vi.waitFor(
          () =>
            expect(events).toContainEqual(
              expect.objectContaining({
                kind: 'issue',
                value: expect.objectContaining({ number: issue, pullRequests: [related] }),
              })
            ),
          { timeout: 1000, interval: 10 }
        );
      } finally {
        released.open();
        await sync;
      }
    })
);

it.each([
  { failOther: false, link: 'mentionedIssues', field: 'crossReferencedIssues' },
  { failOther: true, link: 'mentionedIssues', field: 'crossReferencedIssues' },
  { failOther: false, link: 'closingIssues', field: 'linkedIssues' },
  { failOther: true, link: 'closingIssues', field: 'linkedIssues' },
] as const)(
  'publishes newly evidenced PR associations independently of collection success: $field/$failOther',
  drivenAdapterIntegrationTests,
  async ({ failOther, link, field }) =>
    withGitHub(async (github) => {
      const { issue, related } = closedAssociation(github, link);
      const other = addIssue(github);
      const { events, sync } = published(
        intercepted(github.github, {
          issue: (number) => (failOther && number === other ? missing : undefined),
        })
      );
      const outcome = await sync.then(
        () => 'succeeded',
        () => 'failed'
      );
      expect(outcome).toBe(failOther ? 'failed' : 'succeeded');
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: 'pull',
          value: expect.objectContaining({ number: related, [field]: [issue] }),
        })
      );
    })
);

it.each([0, 1])(
  'publishes an enriched complete PR while the required checks of PR %i are blocked',
  drivenAdapterIntegrationTests,
  async (blockedIndex) =>
    withGitHub(async (github) => {
      const related = [1, 2].map((index) => {
        const issue = addIssue(github);
        const headRefOid = String(index).repeat(40);
        const number = github.createPullRequest({
          headRefName: `related-${index}`,
          headRefOid,
          mentionedIssues: [issue],
        });
        github.startCheck(headRefOid, 'check');
        return { issue, number };
      });
      const [blocked, ready] = [related[blockedIndex], related[1 - blockedIndex]];
      const entered = gate();
      const released = gate();
      const readCheckRequirements: GitHub['readCheckRequirements'] = async (checks, options) => {
        if (checks.some(({ pullRequest }) => pullRequest === blocked?.number)) {
          entered.open();
          await released.opened;
        }
        return github.github.readCheckRequirements(checks, options);
      };
      const { events, sync } = published({ ...github.github, readCheckRequirements });
      const enriched = (pull: (typeof related)[number] | undefined) =>
        expect.objectContaining({
          kind: 'pull',
          value: expect.objectContaining({
            number: pull?.number,
            crossReferencedIssues: [pull?.issue],
          }),
        });
      try {
        await entered.opened;
        await vi.waitFor(() => expect(events).toContainEqual(enriched(ready)), {
          timeout: 1000,
          interval: 10,
        });
      } finally {
        released.open();
        await sync;
      }
      expect(events).toContainEqual(enriched(blocked));
    })
);

it(
  'fails closed when the Project holds more than 1000 open issues',
  drivenAdapterIntegrationTests,
  async () =>
    withGitHub(async (github) => {
      const recorded = recordingSelections(github, {
        index: (index) => ({
          ...index,
          items: Array.from({ length: 1001 }, (_, position) => ({
            id: `item-${position}`,
            updatedAt: now,
            isArchived: false,
            content: {
              __typename: 'Issue',
              number: position + 1,
              url: `https://github.com/rafaeltab/wallpaperdb/issues/${position + 1}`,
              state: 'OPEN',
              updatedAt: now,
            },
          })),
        }),
      });
      await expect(factsOf(recorded.github)).rejects.toMatchObject({ _tag: 'Unavailable' });
      expect(recorded.selections).toEqual([]);
    })
);

it.each([
  ['issue', { issue: () => ({ fields: { number: 9 } }) }],
  ['pull', { pullRequest: () => ({ fields: { url: pullRequestUrl(9) } }) }],
] as const)(
  'fails only the %s GitHub answers with another identity',
  drivenAdapterIntegrationTests,
  async (kind, interception) =>
    withGitHub(async (github) => {
      const number = kind === 'issue' ? addIssue(github) : addPullRequest(github);
      const { events, sync } = published(intercepted(github.github, interception));
      await expect(sync).rejects.toMatchObject({ _tag: 'Unavailable' });
      expect(events).toEqual([
        { kind: 'failure', key: `${kind}:${number}`, error: 'github-observations' },
      ]);
    })
);

it.each([
  { label: 'with pull requests observed', readPullRequests: true, expectedUnobserved: undefined },
  { label: 'with pull requests unobserved', readPullRequests: false, expectedUnobserved: true },
])(
  'runs the evaluate callback and publishes evaluated issues $label',
  drivenAdapterIntegrationTests,
  async ({ readPullRequests, expectedUnobserved }) =>
    withGitHub(async (github) => {
      const number = addIssue(github, { labels: ['ready-for-agent'] });
      const evaluation = {
        allowed: true,
        blockersReady: true,
        verifiedAt: 100,
        prerequisites: [],
      };
      const { events, sync } = published(github.github, {
        readPullRequests,
        evaluate: (facts) =>
          Effect.succeed({
            ...facts,
            issues: facts.issues.map((issue) => ({ ...issue, evaluation })),
          }),
      });
      expect((await sync).issues).toEqual([expect.objectContaining({ number, evaluation })]);
      expect(
        events.filter((item) => item.kind === 'issue' && item.value.evaluation !== undefined)
      ).toEqual([
        {
          kind: 'issue',
          ...(expectedUnobserved ? { pullRequestsUnobserved: true } : {}),
          value: expect.objectContaining({ number, evaluation }),
        },
      ]);
    })
);

it(
  'spends one point on each Project page, batch of 20 items and pull request with checks',
  drivenAdapterIntegrationTests,
  async () =>
    withGitHub(async (github) => {
      for (let index = 0; index < 60; index++) addIssue(github);
      for (let index = 0; index < 50; index++) addIssue(github, { state: 'CLOSED' });
      const pullRequests = Array.from({ length: 25 }, (_, index) =>
        addPullRequest(github, { headRefName: `topic-${index}` })
      );
      for (const branch of ['topic-0', 'topic-1']) {
        const commit = github.pushCommit(branch);
        github.startCheck(commit, 'E2E Tests');
      }
      const listed = 60 + 50 + pullRequests.length;

      await factsOf(github.github);

      const spent = new Map<string, { requests: number; points: number }>();
      for (const { operation, cost } of github.requests()) {
        const { requests, points } = spent.get(operation) ?? { requests: 0, points: 0 };
        spent.set(operation, { requests: requests + 1, points: points + cost });
      }
      const pages = Math.ceil(listed / 100);
      // Every item is named twice: for what only changes with its timestamps and for the rest.
      const batches = 2 * (Math.ceil(60 / 20) + Math.ceil(pullRequests.length / 20));
      expect(Object.fromEntries(spent)).toEqual({
        readProjectIndex: { requests: pages, points: pages },
        selectIssuesAndPullRequests: { requests: batches, points: batches },
        readCheckRequirements: { requests: 2, points: 2 },
      });
    })
);
