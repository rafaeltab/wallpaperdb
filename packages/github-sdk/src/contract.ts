import type { BranchRef } from './branch-ref.js';
import type { CommitRelation } from './commit-relation.js';
import type { CommitComparison } from './comparison.js';
import type { Issue } from './issue.js';
import type { ListedProjectItem, Project } from './project.js';
import type { IndexedProjectItem } from './project-index.js';
import type { RestIssue } from './issue-dependencies.js';
import type { PullRequest } from './pull-request.js';
import type { PullRequestMerge } from './pull-request-merge.js';
import type { RateLimit } from './rate-limit.js';
import type { RestPullRequest } from './rest-pull-request.js';
import type { Repository } from './repository.js';
import type { SelectedPullRequest } from './selected-pull-request.js';
import type { Stack, StackDetails } from './stack.js';
import type { WorkflowJob, WorkflowRun } from './workflow-runs.js';

export interface ProjectReference {
  readonly owner: string;
  readonly number: number;
}

export interface GitHubConfig {
  /** REST root, such as `https://api.github.com`. GraphQL is served from `graphql` below it. */
  readonly baseUrl: string;
  readonly token: string;
  readonly owner: string;
  readonly repository: string;
  readonly project: ProjectReference;
}

export interface CallOptions {
  readonly signal?: AbortSignal;
  /** Applies to each request of a call that makes several. */
  readonly timeoutMs?: number;
  /**
   * Called with the facts of each answer GitHub gives, also one that refuses the request, so the
   * cost of a call that makes several requests is known request by request.
   */
  readonly onAnswer?: (facts: ResponseFacts) => void;
}

export interface IssueReadOptions extends CallOptions {
  /** Names of the Project fields to read on each Project item of an issue. Defaults to none. */
  readonly projectFields?: readonly string[];
}

export interface PagedOptions extends CallOptions {
  /** How many entries each request asks for: 100 at most, which is the default. */
  readonly pageSize?: number;
}

export interface IssueListOptions extends IssueReadOptions {
  /** Lists only issues in one of these states. Defaults to every state. */
  readonly states?: readonly Issue['state'][];
  /** The most issues to read, oldest first. Defaults to all of them. */
  readonly limit?: number;
  /** How many issues each request asks for: 100 at most, which is the default. */
  readonly pageSize?: number;
}

export interface IssueList {
  /** In the order the issues were created. */
  readonly issues: readonly Issue[];
  /** How many issues GitHub holds in the listed states, which `limit` can keep the list below. */
  readonly totalCount: number;
}

export interface IssueLookup {
  readonly number: number;
  /** `null` when the repository has no issue with this number. */
  readonly issue: Issue | null;
}

export interface PullRequestListOptions extends PagedOptions {
  /** Lists only pull requests in one of these states. Defaults to every state. */
  readonly states?: readonly PullRequest['state'][];
  readonly head?: string;
  readonly base?: string;
  /** The most pull requests to read, oldest first. Defaults to all of them. */
  readonly limit?: number;
}

export interface PullRequestList {
  readonly pullRequests: readonly PullRequest[];
  /** How many pull requests GitHub holds that match, which `limit` can keep the list below. */
  readonly totalCount: number;
}

export interface PullRequestLookup {
  readonly number: number;
  /** `null` when the repository has no pull request with this number. */
  readonly pullRequest: PullRequest | null;
}

export interface IssueAndPullRequestNumbers {
  readonly issues?: readonly number[];
  readonly pullRequests?: readonly number[];
}

export interface IssueAndPullRequestLookups {
  readonly issues: readonly IssueLookup[];
  readonly pullRequests: readonly PullRequestLookup[];
}

export interface FieldSelection<Field extends string> {
  readonly numbers: readonly number[];
  readonly fields: readonly Field[];
}

/** One item of a read that reports each item by itself. */
export type ItemRead<Item> =
  | { readonly number: number; readonly ok: true; readonly item: Item }
  | { readonly number: number; readonly ok: false; readonly failure: GitHubFailure };

export interface BranchLookup {
  readonly name: string;
  /** The commit at the tip. `null` when the repository has no branch by this name. */
  readonly oid: string | null;
}

/** What to read in one request. Reading a branch needs access to the repository's contents. */
export interface ItemSelection<
  IssueField extends keyof Issue,
  PullRequestField extends keyof SelectedPullRequest,
> {
  readonly issues?: FieldSelection<IssueField>;
  readonly pullRequests?: FieldSelection<PullRequestField>;
  readonly branches?: readonly string[];
  readonly defaultBranch?: boolean;
}

export interface SelectedIssuesAndPullRequests<
  IssueField extends keyof Issue,
  PullRequestField extends keyof SelectedPullRequest,
> {
  readonly issues: readonly ItemRead<Pick<Issue, IssueField>>[];
  readonly pullRequests: readonly ItemRead<Pick<SelectedPullRequest, PullRequestField>>[];
  /** In the order the branches were named. */
  readonly branches: readonly BranchLookup[];
  /** `null` when it was not asked for or the repository has no commits. */
  readonly defaultBranch: { readonly name: string; readonly oid: string } | null;
}

export interface PullRequestSelection<Field extends keyof SelectedPullRequest>
  extends PagedOptions {
  readonly fields: readonly Field[];
  /** Selects only pull requests in one of these states. Defaults to every state. */
  readonly states?: readonly PullRequest['state'][];
  readonly head?: string;
  readonly base?: string;
  /** The most pull requests to read, newest first. Defaults to all of them. */
  readonly limit?: number;
}

export interface SelectedPullRequestList<Field extends keyof SelectedPullRequest> {
  /** Newest first. */
  readonly pullRequests: readonly Pick<SelectedPullRequest, Field>[];
  /** How many pull requests GitHub holds that match, which `limit` can keep the list below. */
  readonly totalCount: number;
}

export interface WorkflowRunListOptions extends PagedOptions {
  /** The most workflow runs to read, newest first. Defaults to all of them. */
  readonly limit?: number;
}

export interface WorkflowRunList {
  /** Newest first. */
  readonly workflowRuns: readonly WorkflowRun[];
  /** How many workflow runs GitHub holds, which `limit` can keep the list below. */
  readonly totalCount: number;
}

export interface WorkflowJobListOptions extends PagedOptions {
  /** The most jobs to read. Defaults to all of them. */
  readonly limit?: number;
}

export interface WorkflowJobList {
  readonly jobs: readonly WorkflowJob[];
  /** How many jobs the run's latest attempt has, which `limit` can keep the list below. */
  readonly totalCount: number;
}

export interface ProjectItemListOptions extends PagedOptions {
  /** A filter in GitHub's Project filter syntax, such as `is:issue updated:>=2026-01-01`. */
  readonly query?: string;
  readonly archivedStates?: readonly ('ARCHIVED' | 'NOT_ARCHIVED')[];
  readonly limit?: number;
}

export interface ProjectItemList {
  readonly projectId: string;
  readonly items: readonly ListedProjectItem[];
  readonly totalCount: number;
}

export interface ProjectIndexOptions extends PagedOptions {
  readonly query?: string;
  /** The content to read of an item. Defaults to issues and pull requests. */
  readonly contents?: readonly ('Issue' | 'PullRequest')[];
  readonly limit?: number;
}

export interface ProjectIndex {
  readonly projectId: string;
  /** Read with the first page of items. `null` when the repository has no commits. */
  readonly defaultBranch: { readonly name: string; readonly oid: string } | null;
  readonly items: readonly IndexedProjectItem[];
  readonly totalCount: number;
}

export interface CheckReference {
  /** The `id` of a check run or a status context. */
  readonly id: string;
  /** Number of the pull request the check may be required of. */
  readonly pullRequest: number;
}

export interface CheckRequirement extends CheckReference {
  /** `null` when GitHub has no check run or status context with this id, or no such pull request. */
  readonly isRequired: boolean | null;
}

/** Each fact is `null` when GitHub did not send it with the response. */
export interface QuotaFacts {
  readonly resource: string | null;
  readonly limit: number | null;
  readonly remaining: number | null;
  readonly used: number | null;
  readonly resetAt: string | null;
  readonly retryAfterSeconds: number | null;
  readonly graphqlCost: number | null;
}

/** `null` when GitHub did not report scopes, as for tokens that carry no OAuth scopes header. */
export type TokenScopes = readonly string[] | null;

/** One entry of a GraphQL response's `errors`. `type` is GitHub's error class, such as `NOT_FOUND`. */
export interface GraphqlErrorDetail {
  readonly type: string | null;
  readonly message: string;
  readonly path: readonly (string | number)[] | null;
  readonly locations: readonly { readonly line: number; readonly column: number }[] | null;
  readonly extensions: Readonly<Record<string, unknown>> | null;
}

export interface ValidationErrorDetail {
  readonly resource: string | null;
  readonly field: string | null;
  readonly code: string | null;
  readonly message: string | null;
  readonly value: unknown;
}

interface Refused<Kind extends string> {
  readonly kind: Kind;
  readonly status: number;
  readonly message: string;
}

/**
 * GitHub answered and refused the request. `status` is the HTTP status of that answer, which is 200
 * when a GraphQL response reports a rate limit as an error entry.
 */
export type GitHubRefusal =
  | Refused<
      | 'authentication'
      | 'permission'
      | 'not-found'
      | 'primary-quota-exhausted'
      | 'secondary-rate-limit'
      | 'server-error'
    >
  | (Refused<'validation-rejected'> & { readonly errors: readonly ValidationErrorDetail[] });

export type GitHubFailure =
  | { readonly kind: 'unavailable'; readonly message: string }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'cancelled' }
  | GitHubRefusal
  | { readonly kind: 'graphql-errors'; readonly errors: readonly GraphqlErrorDetail[] }
  /** GitHub holds more of a list or connection than the read could return. */
  | { readonly kind: 'incomplete-read'; readonly message: string }
  | { readonly kind: 'malformed-response'; readonly message: string };

export interface ResponseFacts {
  readonly quota: QuotaFacts;
  readonly scopes: TokenScopes;
}

export type GitHubResult<Value> =
  | ({ readonly ok: true; readonly value: Value } & ResponseFacts)
  | ({ readonly ok: false; readonly failure: GitHubFailure } & ResponseFacts);

export interface Access {
  readonly readable: true;
}

export interface ProjectAccess extends Access {
  readonly viewerCanUpdate: boolean;
}

export interface GitHub {
  readRepository(options?: CallOptions): Promise<GitHubResult<Repository>>;
  readRateLimit(options?: CallOptions): Promise<GitHubResult<RateLimit>>;
  checkIssueAccess(options?: CallOptions): Promise<GitHubResult<Access>>;
  checkPullRequestAccess(options?: CallOptions): Promise<GitHubResult<Access>>;
  checkProjectAccess(options?: CallOptions): Promise<GitHubResult<ProjectAccess>>;
  readIssue(number: number, options?: IssueReadOptions): Promise<GitHubResult<Issue>>;
  /** Reads the issues in one request and reports each in the order its number was given. */
  readIssues(
    numbers: readonly number[],
    options?: IssueReadOptions
  ): Promise<GitHubResult<readonly IssueLookup[]>>;
  /** Reads every page, each with a request of its own, or fails as a whole. */
  listIssues(options?: IssueListOptions): Promise<GitHubResult<IssueList>>;
  /**
   * Reads the issues that block an issue through the REST dependencies endpoint, in the order the
   * dependencies were added. Reads every page, each with a request of its own, or fails as a whole.
   */
  readIssueBlockedBy(
    number: number,
    options?: PagedOptions
  ): Promise<GitHubResult<readonly RestIssue[]>>;
  readPullRequest(number: number, options?: CallOptions): Promise<GitHubResult<PullRequest>>;
  readPullRequests(
    numbers: readonly number[],
    options?: CallOptions
  ): Promise<GitHubResult<readonly PullRequestLookup[]>>;
  listPullRequests(options?: PullRequestListOptions): Promise<GitHubResult<PullRequestList>>;
  /** Reads only the named fields of the matching pull requests, or fails as a whole. */
  selectPullRequests<Field extends keyof SelectedPullRequest>(
    selection: PullRequestSelection<Field>
  ): Promise<GitHubResult<SelectedPullRequestList<Field>>>;
  /** Reads where a pull request was merged through the REST API, with the base's repository. */
  readPullRequestMerge(
    number: number,
    options?: CallOptions
  ): Promise<GitHubResult<PullRequestMerge>>;
  readIssuesAndPullRequests(
    numbers: IssueAndPullRequestNumbers,
    options?: IssueReadOptions
  ): Promise<GitHubResult<IssueAndPullRequestLookups>>;
  /**
   * Reads only the named fields, with the token access those fields need, and the named branches in
   * one request. An item that is missing or cannot be read fails by itself.
   */
  selectIssuesAndPullRequests<
    IssueField extends keyof Issue = never,
    PullRequestField extends keyof SelectedPullRequest = never,
  >(
    selection: ItemSelection<IssueField, PullRequestField>,
    options?: IssueReadOptions
  ): Promise<GitHubResult<SelectedIssuesAndPullRequests<IssueField, PullRequestField>>>;
  /**
   * Compares the head with the base, each a branch name or a commit SHA, in one request. Fails as
   * an incomplete read when GitHub leaves out commits or may leave out changed files.
   */
  compareCommits(
    base: string,
    head: string,
    options?: CallOptions
  ): Promise<GitHubResult<CommitComparison>>;
  /** Compares two commits or branches of any distance, without their commits and changed files. */
  readCommitRelation(
    base: string,
    head: string,
    options?: CallOptions
  ): Promise<GitHubResult<CommitRelation>>;
  /** A repository without the branch is a `not-found` failure. */
  readBranchRef(name: string, options?: CallOptions): Promise<GitHubResult<BranchRef>>;
  readCheckRequirements(
    checks: readonly CheckReference[],
    options?: CallOptions
  ): Promise<GitHubResult<readonly CheckRequirement[]>>;
  listWorkflowRuns(options?: WorkflowRunListOptions): Promise<GitHubResult<WorkflowRunList>>;
  readWorkflowRunJobs(
    run: number,
    options?: WorkflowJobListOptions
  ): Promise<GitHubResult<WorkflowJobList>>;
  changePullRequestBase(
    number: number,
    base: string,
    options?: CallOptions
  ): Promise<GitHubResult<RestPullRequest>>;
  readPullRequestStacks(
    pullRequest: number,
    options?: PagedOptions
  ): Promise<GitHubResult<readonly Stack[]>>;
  createStack(
    pullRequests: readonly number[],
    options?: CallOptions
  ): Promise<GitHubResult<StackDetails>>;
  addPullRequestsToStack(
    stack: number,
    pullRequests: readonly number[],
    options?: CallOptions
  ): Promise<GitHubResult<StackDetails>>;
  readProject(options?: CallOptions): Promise<GitHubResult<Project>>;
  listProjectItems(options?: ProjectItemListOptions): Promise<GitHubResult<ProjectItemList>>;
  /**
   * Reads which issues and pull requests the Project holds and when they last changed, with the
   * repository's default branch. Takes one request for each page of items.
   */
  readProjectIndex(options?: ProjectIndexOptions): Promise<GitHubResult<ProjectIndex>>;
}
