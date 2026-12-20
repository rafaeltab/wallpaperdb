import type {
  GitHub,
  GitHubFailure,
  GitHubResult,
  GraphqlErrorDetail,
  RateLimit,
  ResourceQuota,
  ResponseFacts,
} from '@wallpaperdb/github-sdk';
import type {
  Admission,
  GitHubSimulation,
  OperationName,
  ProtocolDriver,
  QuotaSnapshot,
  Refusal,
} from '../contract.js';
import { type Answer, type Reading, startCall } from './sdk-answers.js';
import { batchedReads } from './sdk-batched-reads.js';
import { checkOperations } from './sdk-checks.js';
import { commitOperations } from './sdk-commits.js';
import { issueOperations } from './sdk-issues.js';
import { projectOperations, reportsMissingProject } from './sdk-projects.js';
import { pullRequestOperations } from './sdk-pull-requests.js';
import { stackOperations } from './sdk-stacks.js';
import { workflowOperations } from './sdk-workflows.js';

const noResponseFacts: ResponseFacts = {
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

const instant = (seconds: number) => new Date(seconds * 1000).toISOString();

function responseFacts(
  { quota, scopes, graphqlCost }: Admission,
  retryAfterSeconds: number | null = null
): ResponseFacts {
  return {
    quota: {
      resource: quota.resource,
      limit: quota.limit,
      remaining: quota.remaining,
      used: quota.used,
      resetAt: instant(quota.resetAtSeconds),
      retryAfterSeconds,
      graphqlCost,
    },
    scopes: scopes === null ? null : [...scopes],
  };
}

function resourceQuota({ limit, used, remaining, resetAtSeconds }: QuotaSnapshot): ResourceQuota {
  return { limit, used, remaining, resetAt: instant(resetAtSeconds) };
}

function rateLimit({ resources, rate }: ReturnType<GitHubSimulation['rateLimit']>): RateLimit {
  return {
    resources: Object.fromEntries(
      Object.entries(resources).map(([resource, quota]) => [resource, resourceQuota(quota)])
    ),
    rate: resourceQuota(rate),
  };
}

/** What the SDK reports when GitHub closes the connection without answering. */
const connectionClosed: GitHubFailure = {
  kind: 'unavailable',
  message: 'fetch failed: other side closed',
};

function refused({ failure: kind, status, message, errors }: Refusal): GitHubFailure {
  return kind === 'validation-rejected'
    ? { kind, status, message, errors }
    : { kind, status, message };
}

function failed<Value>(
  failure: GitHubFailure,
  facts: ResponseFacts = noResponseFacts
): GitHubResult<Value> {
  return { ok: false, failure, ...facts };
}

/**
 * GitHub lists the errors a query caused before any it was scripted to report, and the SDK fails
 * the read with them all unless it expects every one.
 */
function answered<Value>(
  reading: Reading<Value>,
  scripted: readonly GraphqlErrorDetail[],
  facts: ResponseFacts
): GitHubResult<Value> {
  const caused =
    'failure' in reading && reading.failure.kind === 'graphql-errors'
      ? reading.failure.errors
      : (reading.errors ?? []);
  const errors = [...caused, ...scripted];
  const expected = reading.expects ?? (() => false);
  if (!errors.every(expected)) return failed({ kind: 'graphql-errors', errors }, facts);
  return 'failure' in reading
    ? failed(reading.failure, facts)
    : { ok: true, value: reading.value, ...facts };
}

/** Where the SDK's document for each list read page by page selects the list. */
const listPaths: Partial<Record<OperationName, string>> = {
  listIssues: 'repository.issues',
  listPullRequests: 'repository.pullRequests',
  selectPullRequests: 'repository.pullRequests',
  listProjectItems: 'repositoryOwner.projectV2.items',
  readProjectIndex: 'repositoryOwner.projectV2.items',
};

/**
 * What the SDK reports for a page GitHub answers as one with a further page but without a cursor
 * to it. The SDK reads the entries of a page before it reads where the page ends, so whatever it
 * already could not report of them is what it reports.
 */
function claimingMore<Value>(operation: OperationName, reading: Reading<Value>): Reading<Value> {
  if ('failure' in reading) return reading;
  const message = `${listPaths[operation]}: GitHub announced a further page without its cursor`;
  return { failure: { kind: 'incomplete-read', message } };
}

/** Implements the SDK's interface directly from the model, without any transport. */
export function sdkDriver(): ProtocolDriver {
  return {
    name: 'sdk',
    async connect(simulation) {
      const closing = new AbortController();

      /** Resolves once the caller gives up on a request GitHub never answers. */
      function abandoned(caller: AbortSignal | undefined, deadline: AbortSignal | undefined) {
        const signals = [caller, deadline, closing.signal].filter((signal) => signal !== undefined);
        return new Promise<GitHubFailure>((resolve) => {
          AbortSignal.any(signals).addEventListener('abort', () => {
            if (caller?.aborted) resolve({ kind: 'cancelled' });
            else resolve(deadline?.aborted ? { kind: 'timeout' } : connectionClosed);
          });
        });
      }

      const answer: Answer = async (operation, options, read, cost) => {
        const { signal, deadline, onAnswer } = startCall(options);
        const report = <Value>(result: GitHubResult<Value>) => {
          onAnswer?.({ quota: result.quota, scopes: result.scopes });
          return result;
        };
        if (signal?.aborted) return failed({ kind: 'cancelled' });
        const outcome = simulation.receive(operation, cost);
        switch (outcome.kind) {
          case 'unavailable':
            return failed(connectionClosed);
          case 'timing-out':
            return failed(await abandoned(signal, deadline));
          case 'refused': {
            const { facts, retryAfterSeconds } = outcome.refusal;
            return report(
              failed(
                refused(outcome.refusal),
                facts ? responseFacts(facts, retryAfterSeconds) : noResponseFacts
              )
            );
          }
          case 'answered': {
            const reading = outcome.claimsMoreResults ? claimingMore(operation, read()) : read();
            return report(
              answered(reading, outcome.graphqlErrors, responseFacts(outcome.admission))
            );
          }
        }
      };

      const github: GitHub = {
        readRepository: (options = {}) =>
          answer('readRepository', options, () => ({ value: simulation.repository() })),
        readRateLimit: (options = {}) =>
          answer('readRateLimit', options, () => ({ value: rateLimit(simulation.rateLimit()) })),
        checkIssueAccess: (options = {}) =>
          answer('checkIssueAccess', options, () => ({ value: { readable: true } })),
        checkPullRequestAccess: (options = {}) =>
          answer('checkPullRequestAccess', options, () => ({ value: { readable: true } })),
        checkProjectAccess: (options = {}) =>
          answer('checkProjectAccess', options, () => ({
            value: { readable: true, viewerCanUpdate: simulation.project().viewerCanUpdate },
            expects: reportsMissingProject,
          })),
        ...issueOperations(simulation, answer),
        ...pullRequestOperations(simulation, answer),
        ...stackOperations(simulation, answer),
        ...batchedReads(simulation, answer),
        ...commitOperations(simulation, answer),
        ...checkOperations(simulation, answer),
        ...workflowOperations(simulation, answer),
        ...projectOperations(simulation, answer),
      };
      return { github, http: null, close: async () => closing.abort() };
    },
  };
}
