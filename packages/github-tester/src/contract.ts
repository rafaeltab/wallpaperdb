import type {
  BranchRef,
  CheckRun,
  CommitComparison,
  GitHub,
  GitHubRefusal,
  GraphqlErrorDetail,
  Issue,
  ListedProjectItem,
  Project,
  ProjectItemListOptions,
  ProjectReference,
  PullRequest,
  PullRequestReview,
  Repository,
  StatusContext,
  ValidationErrorDetail,
  WorkflowJob,
  WorkflowRun,
  WorkflowStep,
} from '@wallpaperdb/github-sdk';
import type { UnsupportedByGitHubTester } from './unsupported.js';

export type OperationName =
  | 'readRepository'
  | 'readRateLimit'
  | 'checkIssueAccess'
  | 'checkPullRequestAccess'
  | 'checkProjectAccess'
  | 'readIssue'
  | 'readIssues'
  | 'listIssues'
  | 'readIssueBlockedBy'
  | 'readPullRequest'
  | 'readPullRequests'
  | 'listPullRequests'
  | 'selectPullRequests'
  | 'readPullRequestMerge'
  | 'readIssuesAndPullRequests'
  | 'selectIssuesAndPullRequests'
  | 'compareCommits'
  | 'readCommitRelation'
  | 'readBranchRef'
  | 'readCheckRequirements'
  | 'listWorkflowRuns'
  | 'readWorkflowRunJobs'
  | 'readProject'
  | 'listProjectItems'
  | 'readProjectIndex'
  | 'changePullRequestBase'
  | 'readPullRequestStacks'
  | 'createStack'
  | 'addPullRequestsToStack';

export interface ScriptedGraphqlError {
  /** GitHub's error class, such as `FORBIDDEN`. */
  readonly type?: string;
  readonly message: string;
  readonly path?: readonly (string | number)[];
}

/** What the simulated GitHub does with a request instead of answering it normally. */
export type ScriptedFailure =
  /** Closes the connection without answering. */
  | { readonly kind: 'unavailable' }
  /** Never answers, so the call ends when its caller's timeout or cancellation does. */
  | { readonly kind: 'timing-out' }
  | { readonly kind: 'secondary-rate-limit'; readonly retryAfterSeconds?: number }
  /** Answers with 401, 403, 404, 410, 422 or a 5xx status. */
  | { readonly kind: 'http-status'; readonly status: number }
  /** Answers a GraphQL request with its data and these errors. */
  | { readonly kind: 'graphql-errors'; readonly errors: readonly ScriptedGraphqlError[] }
  | { readonly kind: 'page-claims-more-results' }
  | { readonly kind: 'state-changed' };

export interface FailureScope {
  /** Limits the script to requests for this operation. */
  readonly operation?: OperationName;
  /** How many requests fail. Defaults to one; `Infinity` fails them until the script is cleared. */
  readonly times?: number;
}

export type SimulatedFailure = ScriptedFailure | { readonly kind: 'primary-quota-exhausted' };

/** One request the simulated GitHub received, described the same way for every driver. */
export interface RecordedRequest {
  readonly operation: OperationName;
  readonly api: 'rest' | 'graphql';
  readonly resource: string;
  readonly cost: number;
  readonly at: string;
  /** `null` when GitHub answered the request normally. */
  readonly failure: SimulatedFailure | null;
}

export interface RecordedHttpRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface HttpEndpoint {
  readonly baseUrl: string;
  readonly token: string;
  /** Every HTTP request the fake server received, including ones it refused. */
  requests(): readonly RecordedHttpRequest[];
}

export interface QuotaSnapshot {
  readonly resource: string;
  readonly limit: number;
  readonly used: number;
  readonly remaining: number;
  readonly resetAtSeconds: number;
}

export interface Admission {
  readonly quota: QuotaSnapshot;
  readonly scopes: readonly string[] | null;
  readonly graphqlCost: number | null;
}

/** An answer in which GitHub refuses the request. */
export interface Refusal {
  readonly failure: GitHubRefusal['kind'];
  readonly status: number;
  readonly message: string;
  readonly errors: readonly ValidationErrorDetail[];
  /** `null` when the answer carries no quota facts or token scopes. */
  readonly facts: Admission | null;
  readonly retryAfterSeconds: number | null;
  /** Set when GitHub reports the refusal as a GraphQL error entry instead of an HTTP error. */
  readonly graphqlErrorType: string | null;
}

export type RequestOutcome =
  | {
      readonly kind: 'answered';
      readonly admission: Admission;
      /** Errors GitHub reports beside the data it answers with. */
      readonly graphqlErrors: readonly GraphqlErrorDetail[];
      readonly claimsMoreResults: boolean;
    }
  | { readonly kind: 'refused'; readonly refusal: Refusal }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'timing-out' };

export interface WriteRejection {
  readonly status: number;
  readonly message: string;
  readonly errors: readonly ValidationErrorDetail[];
}

export type Written<Value> = { readonly value: Value } | { readonly rejection: WriteRejection };

export interface SimulatedStack {
  readonly number: number;
  readonly createdAt: string;
  readonly pullRequests: readonly PullRequest[];
}

export interface SimulatedCheck {
  readonly __typename: 'CheckRun' | 'StatusContext';
  /** The name of a check run or the context of a status. */
  readonly name: string;
}

export interface SimulatedTarget {
  readonly owner: string;
  readonly repository: string;
  readonly project: ProjectReference;
  readonly token: string;
}

export interface ProjectItemFilter {
  readonly query: string | null;
  readonly archivedStates: ProjectItemListOptions['archivedStates'] | null;
}

/** What a protocol driver needs from the model to answer its consumers. */
export interface GitHubSimulation {
  readonly target: SimulatedTarget;
  /**
   * Records the request and decides how GitHub treats it, charging quota when it is answered.
   * `cost` replaces the operation's usual cost for a request whose cost depends on what it asks.
   */
  receive(operation: OperationName, cost?: number): RequestOutcome;
  repository(): Repository;
  /**
   * `null` when the repository has no such issue. Every list is complete, however long, and a
   * Project item holds every field value it has.
   */
  issue(number: number): Issue | null;
  /** Every issue as `issue` describes it, in the order they were created. */
  issues(): readonly Issue[];
  /** `null` when the repository has no such pull request. Every list is complete, however long. */
  pullRequest(number: number): PullRequest | null;
  /** Every pull request as `pullRequest` describes it, in the order they were created. */
  pullRequests(): readonly PullRequest[];
  /** `null` when the repository has no such branch. */
  branchRef(name: string): BranchRef | null;
  /**
   * Compares two branch names or commit ids with every commit and changed file, however many.
   * `null` when the repository lacks either of them or a history they share.
   */
  comparison(base: string, head: string): CommitComparison | null;
  /** `null` when the repository has no check run or status context with this id. */
  check(id: string): SimulatedCheck | null;
  /**
   * Names of the check runs and status contexts the base branch of a pull request requires.
   * `null` when the repository has no such pull request.
   */
  requiredChecks(pullRequest: number): ReadonlySet<string> | null;
  workflowRuns(): readonly WorkflowRun[];
  workflowRunJobs(run: number): readonly WorkflowJob[] | null;
  project(): Project;
  projectItems(filter: ProjectItemFilter): readonly ListedProjectItem[];
  changePullRequestBase(number: number, base: string): Written<PullRequest>;
  stacksOf(pullRequest: number): readonly SimulatedStack[];
  createStack(pullRequests: readonly number[]): Written<SimulatedStack>;
  addPullRequestsToStack(stack: number, pullRequests: readonly number[]): Written<SimulatedStack>;
  rateLimit(): {
    readonly resources: Readonly<Record<string, QuotaSnapshot>>;
    readonly rate: QuotaSnapshot;
  };
  /** Registers unsupported use so the test fails even when the consumer swallows the error. */
  unsupported(feature: string): UnsupportedByGitHubTester;
}

export interface ProtocolConnection {
  readonly github: GitHub;
  readonly http: HttpEndpoint | null;
  close(): Promise<void>;
}

export interface ProtocolDriver {
  readonly name: string;
  connect(simulation: GitHubSimulation): Promise<ProtocolConnection>;
}

/** Fields that follow from the target or from other settings are not set directly. */
export type RepositoryChanges = Partial<
  Omit<
    Repository,
    | 'databaseId'
    | 'defaultBranchRef'
    | 'fullDatabaseId'
    | 'id'
    | 'isEmpty'
    | 'isPrivate'
    | 'name'
    | 'nameWithOwner'
    | 'owner'
    | 'projectsResourcePath'
    | 'projectsUrl'
    | 'resourcePath'
    | 'sshUrl'
    | 'url'
    | 'viewerCanAdminister'
  >
>;

type DerivedIssueField =
  | 'bodyHTML'
  | 'bodyResourcePath'
  | 'bodyText'
  | 'bodyUrl'
  | 'closed'
  | 'closedAt'
  | 'createdAt'
  | 'databaseId'
  | 'fullDatabaseId'
  | 'id'
  | 'number'
  | 'publishedAt'
  | 'resourcePath'
  | 'titleHTML'
  | 'updatedAt'
  | 'url';

type RelatedIssueField =
  | 'assignees'
  | 'author'
  | 'blockedBy'
  | 'closedByPullRequestsReferences'
  | 'comments'
  | 'labels'
  | 'parent'
  | 'projectItems'
  | 'timelineItems';

/** Fields that follow from other settings, and the issue's relations, are not set directly. */
export type IssueChanges = Partial<Omit<Issue, DerivedIssueField | RelatedIssueField>> & {
  /** Label names. A label the repository does not have yet is created. */
  readonly labels?: readonly string[];
  /** Logins of the assigned users. */
  readonly assignees?: readonly string[];
  readonly commentCount?: number;
};

export interface NewIssue extends IssueChanges {
  /** Defaults to the next number GitHub gives. */
  readonly number?: number;
  /** Login of the author. Defaults to the repository owner. */
  readonly author?: string;
}

type DerivedPullRequestField =
  | 'baseRefOid'
  | 'bodyHTML'
  | 'bodyText'
  | 'checksResourcePath'
  | 'checksUrl'
  | 'closed'
  | 'closedAt'
  | 'createdAt'
  | 'fullDatabaseId'
  | 'headRefName'
  | 'id'
  | 'merged'
  | 'mergedAt'
  | 'number'
  | 'permalink'
  | 'publishedAt'
  | 'resourcePath'
  | 'revertResourcePath'
  | 'revertUrl'
  | 'state'
  | 'titleHTML'
  | 'updatedAt'
  | 'url'
  | 'viewerMergeBodyText'
  | 'viewerMergeHeadlineText';

type RelatedPullRequestField =
  | 'author'
  | 'baseRef'
  | 'closingIssuesReferences'
  | 'headRef'
  | 'labels'
  | 'mergeCommit'
  | 'mergedBy'
  | 'reviewRequests'
  | 'reviews'
  | 'statusCheckRollup'
  | 'timelineItems';

/**
 * Fields that follow from other settings, and the pull request's relations, are not set directly.
 * A pull request is closed and merged with statements of their own.
 */
export type PullRequestChanges = Partial<
  Omit<PullRequest, DerivedPullRequestField | RelatedPullRequestField>
> & {
  readonly baseRefName?: string;
  readonly baseRefOid?: string;
  readonly headRefOid?: string;
  /** Follows the reviews of the pull request until it is set. */
  readonly reviewDecision?: PullRequest['reviewDecision'];
  /** Label names. A label the repository does not have yet is created. */
  readonly labels?: readonly string[];
  /** Numbers of the issues the pull request closes once it is merged into the default branch. */
  readonly closingIssues?: readonly number[];
  /** Numbers of the issues the pull request refers to without closing them. */
  readonly mentionedIssues?: readonly number[];
};

export interface NewPullRequest extends PullRequestChanges {
  /** Defaults to the next number GitHub gives. */
  readonly number?: number;
  /**
   * Name of the branch the pull request is opened from. A branch the repository does not have yet
   * is created. The base defaults to the default branch.
   */
  readonly headRefName: string;
  /** Login of the author. Defaults to the repository owner. */
  readonly author?: string;
}

export interface NewStack {
  readonly number?: number;
}

export interface NewCommit {
  /** Defaults to a message naming the commit. */
  readonly message?: string;
  /** Login of the author. Defaults to the repository owner. */
  readonly author?: string;
  /** Paths of the files the commit adds, each with one line. Defaults to one file. */
  readonly files?: readonly string[];
}

export interface NewMerge {
  /** Login of the user who merges it. Defaults to the repository owner. */
  readonly by?: string;
  /** Id of the merge commit, which no commit of the repository has. */
  readonly commit?: string;
}

export interface NewReview {
  /** Login of the reviewer. Defaults to the repository owner. */
  readonly author?: string;
  /** Defaults to a review that only comments. */
  readonly state?: PullRequestReview['state'];
  readonly body?: string;
}

export interface NewCheck {
  /** Defaults to a check that is running. */
  readonly status?: Exclude<CheckRun['status'], 'COMPLETED'>;
  /** Defaults to the page GitHub shows the check run on. */
  readonly detailsUrl?: string | null;
  readonly externalId?: string | null;
}

export interface CheckCompletion {
  /** Defaults to success. */
  readonly conclusion?: NonNullable<CheckRun['conclusion']>;
  readonly title?: string;
  readonly summary?: string;
  readonly text?: string;
}

export interface NewCommitStatus {
  /** Defaults to success. */
  readonly state?: StatusContext['state'];
  readonly description?: string | null;
  readonly targetUrl?: string | null;
}

export interface NewWorkflowStep {
  readonly name: string;
  /** Defaults to a step that completed. */
  readonly status?: 'queued' | 'in_progress' | 'completed';
  /** Defaults to success for a step that completed and to none for any other. */
  readonly conclusion?: WorkflowStep['conclusion'];
}

export interface NewWorkflowJob {
  readonly name: string;
  /** Defaults to a job that is running. */
  readonly status?: NewCheck['status'];
  readonly steps?: readonly NewWorkflowStep[];
}

export interface NewWorkflowRun {
  /** The commit the workflow runs for, named by its id or by a branch that points at it. */
  readonly commit: string;
  /** Name of the workflow. Defaults to `CI`. */
  readonly name?: string;
  /** What started the run. Defaults to a push. */
  readonly event?: string;
  readonly jobs?: readonly NewWorkflowJob[];
}

export type ProjectChanges = Partial<
  Pick<
    Project,
    | 'closed'
    | 'public'
    | 'readme'
    | 'shortDescription'
    | 'template'
    | 'title'
    | 'viewerCanClose'
    | 'viewerCanReopen'
    | 'viewerCanUpdate'
  >
>;

export interface LabelSettings {
  readonly color?: string;
  readonly description?: string | null;
  readonly isDefault?: boolean;
}

export interface UserSettings {
  readonly name?: string | null;
}

export interface QuotaSetting {
  readonly limit: number;
  readonly remaining?: number;
  readonly windowSeconds?: number;
}

export interface GitHubDsl {
  updateRepository(changes: RepositoryChanges): void;
  setDefaultBranch(branch: { readonly name: string; readonly tip: string }): void;
  /** Returns the number GitHub gives the new issue. */
  createIssue(issue?: NewIssue): number;
  updateIssue(number: number, changes: IssueChanges): void;
  setIssueParent(number: number, parent: number | null): void;
  /** Makes `blocker` block the issue. */
  addBlockedBy(number: number, blocker: number): void;
  removeBlockedBy(number: number, blocker: number): void;
  /** Returns the number GitHub gives the new pull request, which no issue has. */
  createPullRequest(pullRequest: NewPullRequest): number;
  updatePullRequest(number: number, changes: PullRequestChanges): void;
  closePullRequest(number: number): void;
  mergePullRequest(number: number, merge?: NewMerge): void;
  addReview(number: number, review?: NewReview): void;
  requestReview(number: number, reviewer: string): void;
  createStack(pullRequests: readonly number[], stack?: NewStack): number;
  addToStack(stack: number, pullRequests: readonly number[]): void;
  dissolveStack(stack: number): void;
  /**
   * Adds a commit to the branch and returns its id. A branch the repository does not have yet is
   * started from the default branch.
   */
  pushCommit(branch: string, commit?: NewCommit): string;
  /**
   * Points the branch at a commit, creating the branch when the repository has none by that name.
   * A commit id the repository does not have becomes a rewrite of the branch's tip. A move that
   * leaves commits behind is a force push to every open pull request based on the branch.
   */
  forceMoveBranch(branch: string, commit: string): void;
  /** Closes the open pull requests based on the branch or opened from it. */
  deleteBranch(branch: string): void;
  startCheck(commit: string, name: string, check?: NewCheck): string;
  completeCheck(commit: string, name: string, completion?: CheckCompletion): void;
  setCommitStatus(commit: string, context: string, status?: NewCommitStatus): string;
  requireCheck(branch: string, name: string): void;
  createWorkflowRun(run: NewWorkflowRun): number;
  /** Moves the named step of a job on. Its times follow the statuses it passes through. */
  updateWorkflowStep(run: number, job: string, step: NewWorkflowStep): void;
  updateProject(changes: ProjectChanges): void;
  addProjectItem(number: number): string;
  setProjectFieldValue(number: number, field: string, option: string | null): void;
  archiveProjectItem(number: number): void;
  restoreProjectItem(number: number): void;
  /** Describes a label of the repository, creating it when the repository has none by that name. */
  setLabel(name: string, label: LabelSettings): void;
  /** Describes a user, as GitHub shows them wherever they author, review or are assigned. */
  setUser(login: string, user: UserSettings): void;
  setTokenScopes(scopes: readonly string[] | null): void;
  /** Starts a fresh quota window for the resource at the current tester time. */
  setQuota(resource: string, quota: QuotaSetting): void;
  advanceTime(milliseconds: number): void;
  /**
   * Fails the next request the script applies to. Scripts are used in the order they were made,
   * and one that carries GraphQL errors waits for a GraphQL request.
   */
  failNextRequest(failure: ScriptedFailure, scope?: FailureScope): void;
  clearScriptedFailures(): void;
  requests(): readonly RecordedRequest[];
}

export interface GitHubTesterOptions {
  readonly driver: ProtocolDriver;
  readonly owner?: string;
  readonly repository?: string;
  readonly project?: ProjectReference;
  readonly token?: string;
  readonly now?: string;
}

export interface GitHubTester extends GitHubDsl {
  readonly driver: string;
  /** The SDK interface a consumer under test talks to, served by the selected driver. */
  readonly github: GitHub;
  readonly http: HttpEndpoint | null;
  /** Rejects when the scenario used something the tester does not support. */
  stop(): Promise<void>;
}
