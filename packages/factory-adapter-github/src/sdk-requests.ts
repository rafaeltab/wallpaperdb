import type {
  CallOptions,
  GitHub,
  GitHubFailure,
  GitHubResult,
  ResponseFacts,
} from '@wallpaperdb/github-sdk';
import type { Dispatch, RateResponse, Refused } from './request-dispatch.js';
import { GitHubAdapterError } from './errors.js';

export type SdkOperation = Exclude<keyof GitHub, 'readRateLimit'>;

export type SdkCall<Name extends SdkOperation, Value> = (
  operation: GitHub[Name],
  options: CallOptions
) => Promise<GitHubResult<Value>>;

export interface SendOptions {
  readonly signal?: AbortSignal;
  readonly priority?: 'work' | 'background';
  /** Reserves quota for one request of a list operation, whose call reads one page only. */
  readonly singlePage?: boolean;
}

export type SdkSend = <Name extends SdkOperation, Value>(
  name: Name,
  call: SdkCall<Name, Value>,
  options?: SendOptions
) => Promise<GitHubResult<Value>>;

const pacing: Record<SdkOperation, { resource: 'core' | 'graphql'; write?: true; paged?: true }> = {
  readRepository: { resource: 'graphql' },
  checkIssueAccess: { resource: 'graphql' },
  checkPullRequestAccess: { resource: 'graphql' },
  checkProjectAccess: { resource: 'graphql' },
  readIssue: { resource: 'graphql' },
  readIssues: { resource: 'graphql' },
  listIssues: { resource: 'graphql', paged: true },
  readIssueBlockedBy: { resource: 'core', paged: true },
  readPullRequest: { resource: 'graphql' },
  readPullRequests: { resource: 'graphql' },
  listPullRequests: { resource: 'graphql', paged: true },
  selectPullRequests: { resource: 'graphql', paged: true },
  readPullRequestMerge: { resource: 'core' },
  readIssuesAndPullRequests: { resource: 'graphql' },
  selectIssuesAndPullRequests: { resource: 'graphql' },
  compareCommits: { resource: 'core' },
  readCommitRelation: { resource: 'core' },
  readBranchRef: { resource: 'graphql' },
  readCheckRequirements: { resource: 'graphql' },
  listWorkflowRuns: { resource: 'core', paged: true },
  readWorkflowRunJobs: { resource: 'core', paged: true },
  changePullRequestBase: { resource: 'core', write: true },
  readPullRequestStacks: { resource: 'core', paged: true },
  createStack: { resource: 'core', write: true },
  addPullRequestsToStack: { resource: 'core', write: true },
  readProject: { resource: 'graphql' },
  listProjectItems: { resource: 'graphql', paged: true },
  readProjectIndex: { resource: 'graphql', paged: true },
};

const requestTimeoutMs = 30_000;
// One timeout covers every page of a call, and a Project sync reads up to 51 pages.
const pagedCallTimeoutMs = 300_000;

const noFacts: Pick<Refused, 'quota' | 'scopes'> = {
  quota: {
    resource: null,
    limit: null,
    remaining: null,
    used: null,
    resetAt: null,
    retryAfterSeconds: null,
    graphqlCost: null,
  },
  scopes: null,
};

const withoutClient = {
  'logged-out': {
    ok: false,
    failure: { kind: 'authentication', status: 401, message: 'No GitHub login' },
    ...noFacts,
  },
  unavailable: {
    ok: false,
    failure: { kind: 'unavailable', message: 'The GitHub login could not be read' },
    ...noFacts,
  },
} satisfies Record<string, Refused>;

/** The SDK client, or why the maintainer's login gave no token to build one with. */
export type GitHubAccess = GitHub | keyof typeof withoutClient;

export function withLogin<Value>(
  github: GitHubAccess,
  call: (github: GitHub, options: CallOptions) => Promise<GitHubResult<Value>>,
  signal: AbortSignal,
  onAnswer?: CallOptions['onAnswer'],
  timeoutMs = requestTimeoutMs
): Promise<GitHubResult<Value>> {
  return typeof github === 'string'
    ? Promise.resolve(withoutClient[github])
    : call(github, { signal, timeoutMs, onAnswer });
}

const rateLimits: ReadonlySet<GitHubFailure['kind']> = new Set([
  'secondary-rate-limit',
  'primary-quota-exhausted',
]);

const unanswered: ReadonlySet<GitHubFailure['kind']> = new Set([
  'unavailable',
  'timeout',
  'cancelled',
]);

function rateResponse({ quota }: ResponseFacts, status = 200): RateResponse {
  const { resource, limit, remaining, resetAt, retryAfterSeconds } = quota;
  return {
    status,
    resource: resource ?? undefined,
    limit: limit ?? undefined,
    remaining: remaining ?? undefined,
    reset: resetAt === null ? undefined : Date.parse(resetAt),
    retryAfter: retryAfterSeconds === null ? undefined : String(retryAfterSeconds),
  };
}

function answer(result: GitHubResult<unknown>): RateResponse {
  const refused = !result.ok && 'status' in result.failure;
  return rateResponse(result, refused ? result.failure.status : 200);
}

export function budgetResponses(result: GitHubResult<unknown>, probe: boolean): RateResponse[] {
  const answered = answer(result);
  if (result.ok) return [answered];
  if (probe && result.failure.kind === 'permission') return [{ ...answered, status: 200 }];
  const limitUnseenByBudget =
    rateLimits.has(result.failure.kind) &&
    answered.remaining !== 0 &&
    ![403, 429].includes(answered.status);
  return limitUnseenByBudget ? [answered, { status: 429 }] : [answered];
}

/** The quota GitHub reported with the pages before the one the result ends with. */
function earlierResponses(
  result: GitHubResult<unknown>,
  answers: readonly ResponseFacts[]
): RateResponse[] {
  const endsUnanswered = !result.ok && unanswered.has(result.failure.kind);
  return (endsUnanswered ? answers : answers.slice(0, -1)).map((facts) => rateResponse(facts));
}

const answerCost = ({ quota }: ResponseFacts) =>
  quota.graphqlCost ?? (quota.resource === 'graphql' ? 2 : 1);

/** An undecodable GraphQL answer without its cost may have cost anything. */
function costUnknown(result: GitHubResult<unknown>): boolean {
  if (result.ok) return false;
  const { resource, graphqlCost } = result.quota;
  return (
    unanswered.has(result.failure.kind) ||
    (result.failure.kind === 'malformed-response' && resource !== 'core' && graphqlCost === null)
  );
}

function charges(
  result: GitHubResult<unknown>,
  answers: readonly ResponseFacts[],
  resource: string,
  estimate: number,
  probe: boolean
): Map<string, number> {
  const costs = new Map<string, number>();
  for (const answered of answers.length > 0 ? answers : [result]) {
    const observed = answered.quota.resource;
    if (observed === null) continue;
    costs.set(observed, probe ? 0 : (costs.get(observed) ?? 0) + answerCost(answered));
  }
  if (!probe && costUnknown(result))
    costs.set(resource, Math.max(estimate, costs.get(resource) ?? 0));
  return costs;
}

/** What to reserve for a read of unknown length. Its unused part is refunded when it ends. */
const pagedEstimate = 1000;

/** A finite category of failure. Provider text may contain credentials or query data. */
type RequestDiagnostic =
  | 'rate-limit'
  | 'authentication'
  | 'connection'
  | 'permissions'
  | 'not-found'
  | 'graphql';

const diagnostics: Partial<Record<GitHubFailure['kind'], RequestDiagnostic>> = {
  unavailable: 'connection',
  authentication: 'authentication',
  permission: 'permissions',
  'not-found': 'not-found',
  'primary-quota-exhausted': 'rate-limit',
  'secondary-rate-limit': 'rate-limit',
  'graphql-errors': 'graphql',
};

export function refusalError(refused: Refused): Error {
  const { status, resource, remaining, reset, retryAfter } = answer(refused);
  return new GitHubAdapterError({
    message: 'GitHub request failed',
    cause: {
      rateLimited: rateLimits.has(refused.failure.kind),
      diagnostics: [diagnostics[refused.failure.kind] ?? 'unclassified-provider-error'],
      responses: [{ status, resource, remaining, reset, retryAfter }],
    },
  });
}

/** GitHub answers a write it refused with an error status, which is never a malformed response. */
export function requireTaken(written: GitHubResult<unknown>): void {
  if (!written.ok && written.failure.kind !== 'malformed-response') throw refusalError(written);
}

export function sdkRequest<Name extends SdkOperation, Value>(
  github: GitHubAccess,
  name: Name,
  call: SdkCall<Name, Value>,
  singlePage = false
): Dispatch<GitHubResult<Value>> {
  const { resource, write, paged } = pacing[name];
  const estimate = paged && !singlePage ? pagedEstimate : resource === 'graphql' ? 10 : 1;
  return {
    mutation: write === true,
    withoutQuota: (refused) => refused,
    plan: () => ({
      resources: [resource],
      estimate,
      prepare: () => async (signal, probe) => {
        const answers: ResponseFacts[] = [];
        const result = await withLogin(
          github,
          (login, options) => call(login[name], options),
          signal,
          (facts) => answers.push(facts),
          paged && !singlePage ? pagedCallTimeoutMs : requestTimeoutMs
        );
        return {
          responses: [...earlierResponses(result, answers), ...budgetResponses(result, probe)],
          charged: charges(result, answers, resource, estimate, probe),
          success: result.ok,
          deliver: () => result,
        };
      },
    }),
  };
}
