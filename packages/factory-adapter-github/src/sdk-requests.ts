import type { CallOptions, GitHub, GitHubFailure, GitHubResult } from '@wallpaperdb/github-sdk';
import type { Dispatch, Refused } from './request-dispatch.js';
import type { RequestDiagnostic } from './request-diagnostics.js';
import type { RateResponse } from './request-process.js';
import { GitHubAdapterError } from './errors.js';

export type SdkOperation = Exclude<keyof GitHub, 'readRateLimit'>;

export type SdkCall<Name extends SdkOperation, Value> = (
  operation: GitHub[Name],
  options: CallOptions
) => Promise<GitHubResult<Value>>;

const pacing: Record<SdkOperation, { resource: 'core' | 'graphql'; write?: true }> = {
  readRepository: { resource: 'graphql' },
  checkIssueAccess: { resource: 'graphql' },
  checkPullRequestAccess: { resource: 'graphql' },
  checkProjectAccess: { resource: 'graphql' },
  readIssue: { resource: 'graphql' },
  readIssues: { resource: 'graphql' },
  listIssues: { resource: 'graphql' },
  readIssueBlockedBy: { resource: 'core' },
  readPullRequest: { resource: 'graphql' },
  readPullRequests: { resource: 'graphql' },
  listPullRequests: { resource: 'graphql' },
  readIssuesAndPullRequests: { resource: 'graphql' },
  compareCommits: { resource: 'core' },
  readBranchRef: { resource: 'graphql' },
  readCheckRequirements: { resource: 'graphql' },
  listWorkflowRuns: { resource: 'core' },
  readWorkflowRunJobs: { resource: 'core' },
  changePullRequestBase: { resource: 'core', write: true },
  readPullRequestStacks: { resource: 'core' },
  createStack: { resource: 'core', write: true },
  addPullRequestsToStack: { resource: 'core', write: true },
  readProject: { resource: 'graphql' },
  listProjectItems: { resource: 'graphql' },
};

const requestTimeoutMs = 30_000;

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
  signal: AbortSignal
): Promise<GitHubResult<Value>> {
  return typeof github === 'string'
    ? Promise.resolve(withoutClient[github])
    : call(github, { signal, timeoutMs: requestTimeoutMs });
}

const rateLimits: ReadonlySet<GitHubFailure['kind']> = new Set([
  'secondary-rate-limit',
  'primary-quota-exhausted',
]);

const costUnknown: ReadonlySet<GitHubFailure['kind']> = new Set([
  'unavailable',
  'timeout',
  'cancelled',
  'malformed-response',
]);

function answer(result: GitHubResult<unknown>): RateResponse {
  const { resource, limit, remaining, resetAt, retryAfterSeconds } = result.quota;
  return {
    status: result.ok || !('status' in result.failure) ? 200 : result.failure.status,
    resource: resource ?? undefined,
    limit: limit ?? undefined,
    remaining: remaining ?? undefined,
    reset: resetAt === null ? undefined : Date.parse(resetAt),
    retryAfter: retryAfterSeconds === null ? undefined : String(retryAfterSeconds),
  };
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

function charges(
  result: GitHubResult<unknown>,
  resource: string,
  estimate: number,
  probe: boolean
): Map<string, number> {
  const observed = result.quota.resource;
  if (probe) return new Map(observed === null ? [] : [[observed, 0]]);
  const costs = new Map<string, number>();
  if (observed !== null)
    costs.set(observed, result.quota.graphqlCost ?? (observed === 'graphql' ? 2 : 1));
  if (!result.ok && costUnknown.has(result.failure.kind))
    costs.set(resource, Math.max(estimate, costs.get(resource) ?? 0));
  return costs;
}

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

export function sdkRequest<Name extends SdkOperation, Value>(
  github: GitHubAccess,
  name: Name,
  call: SdkCall<Name, Value>
): Dispatch<GitHubResult<Value>> {
  const { resource, write } = pacing[name];
  const estimate = resource === 'graphql' ? 10 : 1;
  return {
    mutation: write === true,
    withoutQuota: (refused) => refused,
    plan: () => ({
      resources: [resource],
      estimate,
      prepare: () => async (signal, probe) => {
        const result = await withLogin(
          github,
          (login, options) => call(login[name], options),
          signal
        );
        return {
          responses: budgetResponses(result, probe),
          charged: charges(result, resource, estimate, probe),
          success: result.ok,
          deliver: () => result,
        };
      },
    }),
  };
}
