import type {
  Admission,
  GitHubDsl,
  GitHubSimulation,
  OperationName,
  RecordedRequest,
  Refusal,
  RequestOutcome,
  SimulatedFailure,
  SimulatedTarget,
} from '../contract.js';
import { UnsupportedByGitHubTester } from '../unsupported.js';
import { createBranchState } from './branch-state.js';
import { createCheckState } from './check-state.js';
import { createCommitViews } from './commit-views.js';
import { createFailureScript, type Disruption } from './failure-script.js';
import { createIssueState } from './issue-state.js';
import { itemFilter } from './project-filter.js';
import { createProjectState, type ProjectState } from './project-state.js';
import { createPullRequestState, type PullRequestState } from './pull-request-state.js';
import { createQuotaLedger } from './quota.js';
import { createRepositoryState } from './repository-state.js';
import { createSharedObjects } from './shared-objects.js';
import { createStackState } from './stack-state.js';
import { createWorkflowState } from './workflow-state.js';
import { createWrites } from './writes.js';

const operations = {
  readRepository: { api: 'graphql', resource: 'graphql', cost: 1 },
  readRateLimit: { api: 'rest', resource: 'core', cost: 0 },
  checkIssueAccess: { api: 'graphql', resource: 'graphql', cost: 1 },
  checkPullRequestAccess: { api: 'graphql', resource: 'graphql', cost: 1 },
  checkProjectAccess: { api: 'graphql', resource: 'graphql', cost: 1 },
  readIssue: { api: 'graphql', resource: 'graphql', cost: 1 },
  readIssues: { api: 'graphql', resource: 'graphql', cost: 1 },
  listIssues: { api: 'graphql', resource: 'graphql', cost: 1 },
  readIssueBlockedBy: { api: 'rest', resource: 'core', cost: 1 },
  readPullRequest: { api: 'graphql', resource: 'graphql', cost: 1 },
  readPullRequests: { api: 'graphql', resource: 'graphql', cost: 1 },
  listPullRequests: { api: 'graphql', resource: 'graphql', cost: 1 },
  selectPullRequests: { api: 'graphql', resource: 'graphql', cost: 1 },
  readPullRequestMerge: { api: 'rest', resource: 'core', cost: 1 },
  readIssuesAndPullRequests: { api: 'graphql', resource: 'graphql', cost: 1 },
  selectIssuesAndPullRequests: { api: 'graphql', resource: 'graphql', cost: 1 },
  compareCommits: { api: 'rest', resource: 'core', cost: 1 },
  readCommitRelation: { api: 'rest', resource: 'core', cost: 1 },
  readBranchRef: { api: 'graphql', resource: 'graphql', cost: 1 },
  readCheckRequirements: { api: 'graphql', resource: 'graphql', cost: 1 },
  listWorkflowRuns: { api: 'rest', resource: 'core', cost: 1 },
  readWorkflowRunJobs: { api: 'rest', resource: 'core', cost: 1 },
  readProject: { api: 'graphql', resource: 'graphql', cost: 1 },
  listProjectItems: { api: 'graphql', resource: 'graphql', cost: 1 },
  readProjectIndex: { api: 'graphql', resource: 'graphql', cost: 1 },
  changePullRequestBase: { api: 'rest', resource: 'core', cost: 1 },
  readPullRequestStacks: { api: 'rest', resource: 'core', cost: 1 },
  createStack: { api: 'rest', resource: 'core', cost: 1 },
  addPullRequestsToStack: { api: 'rest', resource: 'core', cost: 1 },
} as const satisfies Record<OperationName, Pick<RecordedRequest, 'api' | 'resource' | 'cost'>>;

/** How GitHub reports an exhausted primary quota on each API. */
const quotaRefusals = {
  graphql: { status: 200, graphqlErrorType: 'RATE_LIMITED' },
  rest: { status: 403, graphqlErrorType: null },
} as const satisfies Record<RecordedRequest['api'], Pick<Refusal, 'status' | 'graphqlErrorType'>>;

/** GitHub writes times to the second, as in `2026-01-01T00:00:00Z`. */
const gitHubTime = (milliseconds: number) =>
  new Date(milliseconds).toISOString().replace(/\.\d+Z$/, 'Z');

export interface Simulation {
  readonly protocol: GitHubSimulation;
  readonly dsl: GitHubDsl;
  /** Throws when the scenario used something the tester does not support. */
  verifySupported(): void;
}

export function createSimulation(target: SimulatedTarget, startedAt: string): Simulation {
  let nowMs = Date.parse(startedAt);
  if (Number.isNaN(nowMs)) throw new TypeError(`The tester start time is not a date: ${startedAt}`);
  const quota = createQuotaLedger(() => nowMs);
  const { owner, repository: name } = target;
  const now = () => gitHubTime(nowMs);
  const branches = createBranchState(owner, name, now);
  const repository = createRepositoryState(owner, name, now(), branches);
  const shared = createSharedObjects(owner, name, now);
  const commits = createCommitViews(owner, name, branches, shared);
  const checks = createCheckState(owner, name, now, { branches, shared });
  const workflows = createWorkflowState(owner, name, now, { branches, commits, checks });
  const numbers = new Set<number>();
  const takeNumber = (wanted?: number) => {
    const number = wanted ?? Math.max(0, ...numbers) + 1;
    if (!(Number.isSafeInteger(number) && number > 0) || numbers.has(number)) {
      throw new RangeError(`GitHub cannot give an issue or pull request the number ${number}.`);
    }
    numbers.add(number);
    return number;
  };
  const issues = createIssueState(owner, name, now, {
    shared,
    takeNumber,
    links: (number) => pullRequests.linksOf(number),
    projectItems: (issue) => project.itemsOf(issue),
  });
  const pullRequests: PullRequestState = createPullRequestState(owner, name, now, {
    shared,
    branches,
    issues,
    rollupOf: checks.rollup,
    takeNumber,
  });
  const project: ProjectState = createProjectState(
    target.project,
    { id: repository.read().id, nameWithOwner: `${owner}/${name}` },
    now,
    { shared, issue: issues.read, pullRequest: pullRequests.read }
  );
  const stacks = createStackState(now, { pullRequests, takeNumber });
  const writes = createWrites({
    pullRequests,
    branches,
    stacks,
    comparison: commits.comparison,
  });
  const recorded: RecordedRequest[] = [];
  const unsupportedFeatures: string[] = [];
  let scopes: readonly string[] | null = ['repo', 'project'];

  function unsupported(feature: string) {
    unsupportedFeatures.push(feature);
    return new UnsupportedByGitHubTester([feature]);
  }

  const script = createFailureScript((operation) => operations[operation].api, unsupported);

  function record(operation: OperationName, cost: number, failure: SimulatedFailure | null) {
    const { api, resource } = operations[operation];
    recorded.push({ operation, api, resource, cost, at: new Date(nowMs).toISOString(), failure });
  }

  function currentFacts(operation: OperationName): Admission {
    return { quota: quota.snapshot(operations[operation].resource), scopes, graphqlCost: null };
  }

  /** `null` when the disruption leaves GitHub answering the request. */
  function withoutAnswer(operation: OperationName, disruption: Disruption): RequestOutcome | null {
    if (disruption.kind === 'graphql-errors' || disruption.kind === 'page-claims-more-results') {
      return null;
    }
    if (disruption.kind !== 'refused') return disruption;
    const { reportsQuota, ...refusal } = disruption.refusal;
    const facts = reportsQuota ? currentFacts(operation) : null;
    // A 403 that reports no quota left is how GitHub signals an exhausted primary quota.
    const failure =
      refusal.failure === 'permission' && facts?.quota.remaining === 0
        ? 'primary-quota-exhausted'
        : refusal.failure;
    return { kind: 'refused', refusal: { ...refusal, failure, facts } };
  }

  function quotaExhausted(operation: OperationName): RequestOutcome {
    return {
      kind: 'refused',
      refusal: {
        failure: 'primary-quota-exhausted',
        message: 'API rate limit exceeded for user ID 1.',
        errors: [],
        facts: currentFacts(operation),
        retryAfterSeconds: null,
        ...quotaRefusals[operations[operation].api],
      },
    };
  }

  return {
    protocol: {
      target,
      receive(operation, cost = operations[operation].cost) {
        const { api, resource } = operations[operation];
        const scripted = script.take(operation);
        const unanswered = scripted && withoutAnswer(operation, scripted.disruption);
        if (unanswered) {
          record(operation, 0, scripted.failure);
          return unanswered;
        }
        const charged = quota.charge(resource, cost);
        if (!charged) {
          record(operation, 0, { kind: 'primary-quota-exhausted' });
          return quotaExhausted(operation);
        }
        record(operation, cost, scripted?.failure ?? null);
        return {
          kind: 'answered',
          admission: { quota: charged, scopes, graphqlCost: api === 'graphql' ? cost : null },
          graphqlErrors:
            scripted?.disruption.kind === 'graphql-errors' ? scripted.disruption.errors : [],
          claimsMoreResults: scripted?.disruption.kind === 'page-claims-more-results',
        };
      },
      repository: repository.read,
      issue: issues.read,
      issues: issues.list,
      pullRequest: pullRequests.read,
      pullRequests: pullRequests.list,
      branchRef: commits.branchRef,
      comparison: commits.comparison,
      check: checks.find,
      requiredChecks(number) {
        const pullRequest = pullRequests.read(number);
        return pullRequest && checks.requiredOn(pullRequest.baseRefName);
      },
      workflowRuns: workflows.list,
      workflowRunJobs: workflows.jobs,
      project: project.read,
      projectItems({ query, archivedStates }) {
        const matches = itemFilter(query ?? '');
        if (!matches) throw unsupported(`the Project filter query "${query}"`);
        const states = archivedStates ?? ['NOT_ARCHIVED'];
        return project
          .items()
          .filter((item) => states.includes(item.isArchived ? 'ARCHIVED' : 'NOT_ARCHIVED'))
          .filter(matches);
      },
      changePullRequestBase: writes.changePullRequestBase,
      stacksOf: stacks.holding,
      createStack: writes.createStack,
      addPullRequestsToStack: writes.addPullRequestsToStack,
      rateLimit() {
        const resources = quota.snapshots();
        return { resources, rate: resources.core };
      },
      unsupported,
    },
    dsl: {
      updateRepository: repository.update,
      setDefaultBranch: repository.setDefaultBranch,
      createIssue: (issue = {}) => issues.create(issue),
      updateIssue: issues.update,
      setIssueParent: issues.setParent,
      addBlockedBy: issues.addBlockedBy,
      removeBlockedBy: issues.removeBlockedBy,
      createPullRequest: pullRequests.create,
      updatePullRequest: pullRequests.update,
      closePullRequest: pullRequests.close,
      mergePullRequest: (number, merge = {}) => pullRequests.merge(number, merge),
      addReview: (number, review = {}) => pullRequests.addReview(number, review),
      requestReview: pullRequests.requestReview,
      createStack: stacks.create,
      addToStack: stacks.add,
      dissolveStack: stacks.dissolve,
      pushCommit: (branch, commit = {}) => branches.push(branch, commit),
      forceMoveBranch(branch, commit) {
        const { before, forced } = branches.forceMove(branch, commit);
        if (before !== null && forced) pullRequests.forcePushBase(branch, before, commit);
      },
      deleteBranch: (branch) => branches.delete(branch, () => pullRequests.deleteBase(branch)),
      startCheck: (commit, name, check = {}) => checks.start(commit, name, check),
      completeCheck: (commit, name, completion = {}) => checks.complete(commit, name, completion),
      setCommitStatus: (commit, context, status = {}) => checks.setStatus(commit, context, status),
      requireCheck: checks.require,
      createWorkflowRun: workflows.create,
      updateWorkflowStep: workflows.updateStep,
      updateProject: project.update,
      addProjectItem: project.addItem,
      setProjectFieldValue: project.setFieldValue,
      archiveProjectItem: project.archiveItem,
      restoreProjectItem: project.restoreItem,
      setLabel: shared.setLabel,
      setUser: shared.setUser,
      setTokenScopes(granted) {
        scopes = granted === null ? null : [...granted];
      },
      setQuota: quota.set,
      advanceTime(milliseconds) {
        if (!(milliseconds >= 0)) throw new RangeError('The tester clock only moves forward.');
        nowMs += milliseconds;
      },
      failNextRequest: (failure, scope = {}) => script.add(failure, scope),
      clearScriptedFailures: script.clear,
      requests: () => [...recorded],
    },
    verifySupported() {
      if (unsupportedFeatures.length > 0) throw new UnsupportedByGitHubTester(unsupportedFeatures);
    },
  };
}
