import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  CommitComparison,
  GitHubFailure,
  GitHubResult,
  Repository,
} from '@wallpaperdb/github-sdk';
import { expect, it } from 'vitest';
import {
  type Capture,
  type CapturedOperation,
  capturedCalls,
  captureGitHub,
  readCaptures,
} from '../src/capture/index.js';
import {
  capturedFailures,
  capturedIssues,
  capturedProject,
  capturedPullRequests,
  missingCheck,
  missingIssue,
} from '../src/capture/operations.js';
import {
  type GitHubDsl,
  type GitHubTester,
  httpDriver,
  runThroughEveryDriver,
  sdkDriver,
  startGitHubTester,
} from '../src/index.js';
import { captureDifferences, shapeDifferences } from './helpers/capture-differences.js';
import { holdWhatTheCaptureReads } from './helpers/capture-repository.js';
import { withReplayedCapture } from './helpers/replay.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

interface RepositoryAnswer {
  readonly data: { readonly repository: Repository };
}

interface Connection {
  readonly nodes: readonly unknown[];
}

/** An issue as GitHub answers it, with each list in a connection. */
type IssueAnswer = Record<string, unknown> &
  Record<
    | 'assignees'
    | 'blockedBy'
    | 'closedByPullRequestsReferences'
    | 'labels'
    | 'projectItems'
    | 'timelineItems',
    Connection
  >;

/** A pull request as GitHub answers it, with each list in a connection. */
type PullRequestAnswer = Record<string, unknown> &
  Record<
    'closingIssuesReferences' | 'labels' | 'reviewRequests' | 'reviews' | 'timelineItems',
    Connection
  > & {
    readonly statusCheckRollup:
      | (Record<string, unknown> & { readonly contexts: Connection })
      | null;
  };

interface ListAnswer<Node> {
  readonly nodes: readonly Node[];
  readonly totalCount: number;
}

/** A cross-reference as GitHub answers it, with the state of its source under a name of its kind. */
interface CrossReferenceAnswer {
  readonly source: Record<string, unknown>;
}

type Found<Node> = { data: { repository: Record<string, Node | null> } };

interface QuotaAnswer {
  readonly limit: number;
  readonly used: number;
  readonly remaining: number;
  readonly reset: number;
}

interface RateLimitAnswer {
  readonly resources: Readonly<Record<string, QuotaAnswer>>;
  readonly rate: QuotaAnswer;
}

/** A branch ref as GitHub answers it, with the parents of its commit in a connection. */
interface BranchRefAnswer {
  readonly data: {
    readonly repository: {
      readonly ref: Record<string, unknown> & {
        readonly target: Record<string, unknown> & { readonly parents: Connection };
      };
    };
  };
}

type RestIssueAnswer = Record<string, unknown> & {
  readonly labels: readonly Record<string, unknown>[];
};

/** Objects of GitHub's REST issue object that the SDK leaves out, as it does a label's archiver. */
const unreportedRestFields = [
  'assignee',
  'issue_dependencies_summary',
  'issue_field_values',
  'milestone',
  'performed_via_github_app',
  'pinned_comment',
  'reactions',
  'repository',
  'status',
  'sub_issues_summary',
  'type',
];

const operations = Object.keys(capturedCalls) as CapturedOperation[];
const instant = (seconds: number) => new Date(seconds * 1000).toISOString();
const quota = ({ reset, ...counts }: QuotaAnswer) => ({ ...counts, resetAt: instant(reset) });

/** The SDK reports the state of an issue or a pull request that refers to an issue as `state`. */
function reportedCrossReference({ source, ...event }: CrossReferenceAnswer) {
  const { issueState, pullRequestState, ...subject } = source;
  return { ...event, source: { ...subject, state: issueState ?? pullRequestState } };
}

/**
 * The SDK reports the Project fields a read named under their names, where GitHub answers each
 * under an alias numbered in the order the read named them.
 */
function reportedProjectItem(answered: Record<string, unknown>, projectFields: readonly string[]) {
  const aliased = (name: string) => /^projectField\d+$/.test(name);
  return {
    ...Object.fromEntries(Object.entries(answered).filter(([name]) => !aliased(name))),
    fieldValues: Object.fromEntries(
      projectFields.map((name, index) => [name, answered[`projectField${index}`]])
    ),
  };
}

/** The SDK reports each connection of an issue as the list of its nodes. */
function reportedIssue(answered: IssueAnswer, projectFields: readonly string[] = []) {
  return {
    ...answered,
    assignees: answered.assignees.nodes,
    blockedBy: answered.blockedBy.nodes,
    closedByPullRequestsReferences: answered.closedByPullRequestsReferences.nodes,
    labels: answered.labels.nodes,
    projectItems: (answered.projectItems.nodes as Record<string, unknown>[]).map((item) =>
      reportedProjectItem(item, projectFields)
    ),
    timelineItems: (answered.timelineItems.nodes as CrossReferenceAnswer[]).map(
      reportedCrossReference
    ),
  };
}

/** The SDK reports each connection of a pull request as the list of its nodes. */
function reportedPullRequest(answered: PullRequestAnswer) {
  const rollup = answered.statusCheckRollup;
  return {
    ...answered,
    closingIssuesReferences: answered.closingIssuesReferences.nodes,
    labels: answered.labels.nodes,
    reviewRequests: answered.reviewRequests.nodes,
    reviews: answered.reviews.nodes,
    statusCheckRollup: rollup && { ...rollup, contexts: rollup.contexts.nodes },
    timelineItems: answered.timelineItems.nodes,
  };
}

/** The SDK reports each connection of the selected fields as the list of its nodes. */
function reportedSelection(answered: PullRequestAnswer) {
  const { timelineItems: _unselected, ...reported } = reportedPullRequest({
    ...answered,
    timelineItems: { nodes: [] },
  });
  return reported;
}

/** What the SDK reports for the numbered items of a read of many, each answered under its alias. */
function lookups<Node, Key extends string>(
  answer: unknown,
  alias: string,
  numbers: readonly number[],
  key: Key,
  reported: (node: Node) => unknown
) {
  const { repository } = (answer as Found<Node>).data;
  return numbers.map((number, index) => {
    const answered = repository[`${alias}${index}`];
    return { number, [key]: answered && reported(answered) };
  });
}

const unreportedPullRequestFields = [
  '_links',
  'assignee',
  'auto_merge',
  'milestone',
  'requested_teams',
];

interface RestPullRequestAnswer extends Record<string, unknown> {
  readonly base: Record<string, unknown>;
  readonly head: Record<string, unknown>;
  readonly labels: readonly Record<string, unknown>[];
}

function without(answered: Record<string, unknown>, fields: readonly string[]) {
  return Object.fromEntries(Object.entries(answered).filter(([field]) => !fields.includes(field)));
}

/** Objects of GitHub's REST workflow run object that the SDK leaves out. */
const unreportedRunFields = [
  'head_repository',
  'pull_requests',
  'referenced_workflows',
  'repository',
];

interface WorkflowRunsAnswer {
  readonly total_count: number;
  readonly workflow_runs: readonly Record<string, unknown>[];
}

interface ProjectAnswer<Project> {
  readonly data: { readonly repositoryOwner: { readonly projectV2: Project } };
}

interface ItemAnswer extends Record<string, unknown> {
  readonly content: Record<string, unknown>;
  readonly fieldValues: Connection;
}

interface ItemsAnswer {
  readonly id: string;
  readonly items: ListAnswer<ItemAnswer>;
}

/** The SDK reports the state of an item's issue or pull request as `state`. */
function reportedListedItem({ content, fieldValues, ...item }: ItemAnswer) {
  const { issueState, pullRequestState, ...subject } = content;
  return {
    ...item,
    content: { ...subject, state: issueState ?? pullRequestState },
    fieldValues: fieldValues.nodes,
  };
}

/**
 * The value the SDK must report for what GitHub answered, so that a field the SDK's schema drops
 * or misreads fails here. For an operation whose capture is of a failure it is that failure. An
 * operation the SDK gains needs an entry before the tests compile.
 */
const reportedValues: Record<CapturedOperation, (answers: readonly unknown[]) => unknown> = {
  readRepository: ([answer]) => (answer as RepositoryAnswer).data.repository,
  readRateLimit: ([answer]) => {
    const { resources, rate } = answer as RateLimitAnswer;
    return {
      resources: Object.fromEntries(
        Object.entries(resources).map(([resource, counts]) => [resource, quota(counts)])
      ),
      rate: quota(rate),
    };
  },
  checkIssueAccess: () => ({ readable: true }),
  checkPullRequestAccess: () => ({ readable: true }),
  checkProjectAccess: ([answer]) => {
    const { projectV2 } = (answer as ProjectAnswer<{ readonly viewerCanUpdate: boolean }>).data
      .repositoryOwner;
    return { readable: true, viewerCanUpdate: projectV2.viewerCanUpdate };
  },
  readIssue: ([answer]) => {
    const { data } = answer as { data: { repository: { issue: IssueAnswer } } };
    return reportedIssue(data.repository.issue, ['Status']);
  },
  listIssues: (answers) => {
    const pages = (answers as { data: { repository: { issues: ListAnswer<IssueAnswer> } } }[]).map(
      ({ data }) => data.repository.issues
    );
    return {
      issues: pages.flatMap(({ nodes }) => nodes.map((node) => reportedIssue(node))),
      totalCount: pages[pages.length - 1].totalCount,
    };
  },
  readIssueBlockedBy: (answers) =>
    (answers as RestIssueAnswer[][]).flatMap((page) =>
      page.map(({ labels, ...issue }) => ({
        ...Object.fromEntries(
          Object.entries(issue).filter(([field]) => !unreportedRestFields.includes(field))
        ),
        labels: labels.map(({ archived_by: _archivedBy, ...label }) => label),
      }))
    ),
  readIssues: ([answer]) =>
    lookups(
      answer,
      'issue',
      [capturedIssues.issue, capturedIssues.closedBlocker, missingIssue],
      'issue',
      reportedIssue
    ),
  readPullRequest: ([answer]) => {
    const { data } = answer as { data: { repository: { pullRequest: PullRequestAnswer } } };
    return reportedPullRequest(data.repository.pullRequest);
  },
  readPullRequests: ([answer]) =>
    lookups(
      answer,
      'pullRequest',
      [
        capturedPullRequests.open,
        capturedPullRequests.closed,
        capturedPullRequests.merged,
        missingIssue,
      ],
      'pullRequest',
      reportedPullRequest
    ),
  listPullRequests: (answers) => {
    const pages = (
      answers as { data: { repository: { pullRequests: ListAnswer<PullRequestAnswer> } } }[]
    ).map(({ data }) => data.repository.pullRequests);
    return {
      pullRequests: pages.flatMap(({ nodes }) => nodes.map(reportedPullRequest)),
      totalCount: pages[pages.length - 1].totalCount,
    };
  },
  readIssuesAndPullRequests: ([answer]) => ({
    issues: lookups(
      answer,
      'issue',
      [capturedIssues.issue, capturedPullRequests.open],
      'issue',
      reportedIssue
    ),
    pullRequests: lookups(
      answer,
      'pullRequest',
      [capturedPullRequests.open, capturedIssues.issue],
      'pullRequest',
      reportedPullRequest
    ),
  }),
  selectIssuesAndPullRequests: ([answer]) => {
    const { repository } = (
      answer as {
        data: {
          repository: { issue0: IssueAnswer; issue1: null } & Record<string, PullRequestAnswer>;
        };
      }
    ).data;
    const { open, checked } = capturedPullRequests;
    return {
      issues: [
        {
          number: capturedIssues.issue,
          ok: true,
          item: reportedIssue(repository.issue0, ['Status']),
        },
        {
          number: missingIssue,
          ok: false,
          failure: {
            kind: 'not-found',
            status: 200,
            message: `The repository has no issue ${missingIssue}.`,
          },
        },
      ],
      pullRequests: [open, checked].map((number, index) => ({
        number,
        ok: true,
        item: reportedSelection(repository[`pullRequest${index}`]),
      })),
    };
  },
  compareCommits: ([answer]) => answer,
  readCommitRelation: ([answer]) => {
    const { ahead_by, behind_by, merge_base_commit, status } = answer as CommitComparison;
    return { ahead_by, behind_by, merge_base_commit: { sha: merge_base_commit.sha }, status };
  },
  readBranchRef: ([answer]) => {
    const { ref } = (answer as BranchRefAnswer).data.repository;
    return { ...ref, target: { ...ref.target, parents: ref.target.parents.nodes } };
  },
  readCheckRequirements: ([pullRequest, requirements]) => {
    const { checked } = capturedPullRequests;
    const read = pullRequest as { data: { repository: { pullRequest: PullRequestAnswer } } };
    const statuses = (read.data.repository.pullRequest.statusCheckRollup?.contexts.nodes ?? []) as {
      readonly id: string;
    }[];
    const asked = [
      ...statuses.map(({ id }) => ({ id, pullRequest: checked })),
      { id: missingCheck, pullRequest: checked },
      { id: statuses[0].id, pullRequest: missingIssue },
    ];
    const { data } = requirements as {
      data: Record<string, { readonly isRequired: boolean } | null>;
    };
    return asked.map((check, index) => ({
      ...check,
      isRequired: data[`check${index}`]?.isRequired ?? null,
    }));
  },
  listWorkflowRuns: (answers) => {
    const pages = answers as WorkflowRunsAnswer[];
    return {
      workflowRuns: pages.flatMap(({ workflow_runs }) =>
        workflow_runs.map((run) =>
          Object.fromEntries(
            Object.entries(run).filter(([field]) => !unreportedRunFields.includes(field))
          )
        )
      ),
      totalCount: pages[pages.length - 1].total_count,
    };
  },
  readWorkflowRunJobs: ([answer]): GitHubFailure => ({
    kind: 'not-found',
    status: 404,
    message: (answer as { readonly message: string }).message,
  }),
  readProject: ([answer]) => {
    const { projectV2 } = (
      answer as ProjectAnswer<Record<string, unknown> & { fields: Connection }>
    ).data.repositoryOwner;
    return { ...projectV2, fields: projectV2.fields.nodes };
  },
  listProjectItems: (answers) => {
    const pages = (answers as ProjectAnswer<ItemsAnswer>[]).map(
      ({ data }) => data.repositoryOwner.projectV2
    );
    const { id, items } = pages[pages.length - 1];
    return {
      projectId: id,
      items: pages.flatMap((page) => page.items.nodes.map(reportedListedItem)),
      totalCount: items.totalCount,
    };
  },
  readProjectIndex: (answers) => {
    const pages = (
      answers as (ProjectAnswer<ItemsAnswer> & {
        data: {
          repository: { defaultBranchRef: { name: string; target: { oid: string } } };
        };
      })[]
    ).map(({ data }) => data);
    const { name, target } = pages[0].repository.defaultBranchRef;
    const { id, items } = pages[pages.length - 1].repositoryOwner.projectV2;
    return {
      projectId: id,
      defaultBranch: { name, oid: target.oid },
      items: pages.flatMap(({ repositoryOwner }) =>
        repositoryOwner.projectV2.items.nodes.map(({ content, ...item }) => {
          const { issueState, pullRequestState, ...subject } = content;
          return { ...item, content: { ...subject, state: issueState ?? pullRequestState } };
        })
      ),
      totalCount: items.totalCount,
    };
  },
  changePullRequestBase: ([answer]) => {
    const { base, head, labels, ...pullRequest } = answer as RestPullRequestAnswer;
    return {
      ...without(pullRequest, unreportedPullRequestFields),
      base: without(base, ['repo']),
      head: without(head, ['repo']),
      labels: labels.map((label) => without(label, ['archived_by'])),
    };
  },
  createStack: ([answer]) => answer,
  readPullRequestStacks: ([answer]) => answer,
  addPullRequestsToStack: ([, answer]) => answer,
};

/**
 * How many answers of a capture come before the call the capture is of, because that call asks
 * about something GitHub names anew each time and so has to be read first.
 */
const preparingAnswers: Partial<Record<CapturedOperation, number>> = {
  readCheckRequirements: 1,
  addPullRequestsToStack: 1,
};

const stackTheCaptureCreates = (tester: GitHubDsl) =>
  tester.createStack([capturedPullRequests.stackBottom, capturedPullRequests.stackSecond]);

const writtenBefore: Partial<Record<CapturedOperation, (tester: GitHubDsl) => void>> = {
  readPullRequestStacks: stackTheCaptureCreates,
  addPullRequestsToStack: stackTheCaptureCreates,
};

async function stored(operation: CapturedOperation): Promise<Capture> {
  const capture = (await readCaptures()).find((candidate) => candidate.operation === operation);
  if (!capture) throw new Error(`No capture of ${operation} is stored.`);
  return capture;
}

async function captureRepository() {
  const [{ response }] = (await stored('readRepository')).exchanges;
  const { owner, name } = (response.body as RepositoryAnswer).data.repository;
  return {
    target: {
      owner: owner.login,
      repository: name,
      project: { owner: owner.login, number: capturedProject.number },
    },
    scopes: response.headers['x-oauth-scopes'].split(', '),
  };
}

function resemble(tester: GitHubTester, owner: string, scopes: readonly string[]) {
  holdWhatTheCaptureReads(tester, owner);
  tester.setTokenScopes(scopes);
}

/** Captures the simulated GitHub the way the capture script captures the real one. */
async function captureSimulatedGitHub(): Promise<readonly Capture[]> {
  const { target, scopes } = await captureRepository();
  const tester = await startGitHubTester({ driver: httpDriver(), ...target });
  const directory = await mkdtemp(join(tmpdir(), 'simulated-github-captures-'));
  try {
    resemble(tester, target.owner, scopes);
    const { baseUrl = '', token = '' } = tester.http ?? {};
    await captureGitHub({ ...target, baseUrl, token, directory });
    return await readCaptures(directory);
  } finally {
    await rm(directory, { recursive: true });
    await tester.stop();
  }
}

async function replayed(operation: CapturedOperation): Promise<GitHubResult<unknown>> {
  const { target } = await captureRepository();
  return withReplayedCapture(await stored(operation), target, capturedCalls[operation]);
}

it.each(operations)(
  'the SDK sends, and the fake server answers, %s as captured from GitHub',
  drivenAdapterIntegrationTests,
  async (operation) => {
    const simulated = (await captureSimulatedGitHub()).find(
      (capture) => capture.operation === operation
    );

    expect(simulated && captureDifferences(simulated, await stored(operation))).toEqual([]);
  }
);

it.each(operations)(
  'the SDK reports every field and fact GitHub answered to %s',
  drivenAdapterIntegrationTests,
  async (operation) => {
    const { exchanges } = await stored(operation);
    const answers = exchanges.map(({ response }) => response.body);
    const headers = exchanges[exchanges.length - 1].response.headers;
    const reported = answers.slice(preparingAnswers[operation] ?? 0);
    const costs = (reported as { readonly data?: { rateLimit: { cost: number } } }[]).flatMap(
      ({ data }) => (data ? [data.rateLimit.cost] : [])
    );

    const reportedValue = reportedValues[operation](answers);

    const result = await replayed(operation);

    expect(result).toEqual({
      ...(operation in capturedFailures
        ? { ok: false, failure: reportedValue }
        : { ok: true, value: reportedValue }),
      quota: {
        resource: headers['x-ratelimit-resource'],
        limit: Number(headers['x-ratelimit-limit']),
        remaining: Number(headers['x-ratelimit-remaining']),
        used: Number(headers['x-ratelimit-used']),
        resetAt: instant(Number(headers['x-ratelimit-reset'])),
        retryAfterSeconds: null,
        graphqlCost: costs.length > 0 ? costs.reduce((sum, cost) => sum + cost) : null,
      },
      scopes: headers['x-oauth-scopes'].split(', '),
    });
  }
);

it.each(operations)(
  'both drivers report %s the way the SDK reports GitHub',
  drivenAdapterIntegrationTests,
  async (operation) => {
    const { target, scopes } = await captureRepository();
    const real = await replayed(operation);

    const simulated = await runThroughEveryDriver(async (tester) => {
      resemble(tester, target.owner, scopes);
      writtenBefore[operation]?.(tester);
      return capturedCalls[operation](tester.github);
    }, target);

    expect(shapeDifferences(simulated, real)).toEqual([]);
    expect(simulated).toMatchObject({
      quota: { resource: real.quota.resource, graphqlCost: real.quota.graphqlCost },
      scopes: real.scopes,
    });
  }
);

it(
  'a new simulated GitHub grants each resource the quota GitHub grants',
  drivenAdapterIntegrationTests,
  async () => {
    const limits = (resources: Readonly<Record<string, { readonly limit: number }>>) =>
      Object.fromEntries(
        Object.entries(resources).map(([resource, { limit }]) => [resource, limit])
      );
    const [{ response }] = (await stored('readRateLimit')).exchanges;
    const tester = await startGitHubTester({ driver: sdkDriver() });

    const rateLimit = await tester.github.readRateLimit();
    await tester.stop();

    expect(rateLimit.ok && limits(rateLimit.value.resources)).toEqual(
      limits((response.body as RateLimitAnswer).resources)
    );
  }
);
