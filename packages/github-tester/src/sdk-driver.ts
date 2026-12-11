import type {
  CallOptions,
  GitHub,
  GitHubFailure,
  GitHubResult,
  GraphqlErrorDetail,
  Issue,
  IssueLookup,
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
} from './contract.js';
import {
  incompleteRead,
  incompleteReads,
  issueNumber,
  issueNumbers,
  issueQueryCost,
  missingIssueMessage,
} from './issue-reads.js';

/** What GitHub answers a request with: the value the SDK reports, or the failure it reports. */
type Reading<Value> = { readonly value: Value } | { readonly failure: GitHubFailure };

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

function failed<Value>(
  failure: GitHubFailure,
  facts: ResponseFacts = noResponseFacts
): GitHubResult<Value> {
  return { ok: false, failure, ...facts };
}

/** GitHub lists the errors a query caused before any it was scripted to report. */
function answered<Value>(
  reading: Reading<Value>,
  scripted: readonly GraphqlErrorDetail[],
  facts: ResponseFacts
): GitHubResult<Value> {
  const caused =
    'failure' in reading && reading.failure.kind === 'graphql-errors' ? reading.failure.errors : [];
  const errors = [...caused, ...scripted];
  if (errors.length > 0) return failed({ kind: 'graphql-errors', errors }, facts);
  return 'failure' in reading
    ? failed(reading.failure, facts)
    : { ok: true, value: reading.value, ...facts };
}

/** Where the SDK's `ReadIssue` document selects the issue, which GitHub names in its error. */
const readIssueLocation = { line: 3, column: 5 };

function missingIssue(number: number): GitHubFailure {
  return {
    kind: 'graphql-errors',
    errors: [
      {
        type: 'NOT_FOUND',
        message: missingIssueMessage(number),
        path: ['repository', 'issue'],
        locations: [readIssueLocation],
        extensions: null,
      },
    ],
  };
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

      async function answer<Value>(
        operation: OperationName,
        options: CallOptions,
        read: () => Reading<Value>,
        cost?: number
      ): Promise<GitHubResult<Value>> {
        const deadline =
          options.timeoutMs === undefined ? undefined : AbortSignal.timeout(options.timeoutMs);
        if (options.signal?.aborted) return failed({ kind: 'cancelled' });
        const outcome = simulation.receive(operation, cost);
        switch (outcome.kind) {
          case 'unavailable':
            return failed(connectionClosed);
          case 'timing-out':
            return failed(await abandoned(options.signal, deadline));
          case 'refused': {
            const { failure, status, message, facts, retryAfterSeconds } = outcome.refusal;
            return failed(
              { kind: failure, status, message },
              facts ? responseFacts(facts, retryAfterSeconds) : noResponseFacts
            );
          }
          case 'answered':
            return answered(read(), outcome.graphqlErrors, responseFacts(outcome.admission));
        }
      }

      const github: GitHub = {
        readRepository: (options = {}) =>
          answer('readRepository', options, () => ({ value: simulation.repository() })),
        readRateLimit: (options = {}) =>
          answer('readRateLimit', options, () => ({ value: rateLimit(simulation.rateLimit()) })),
        async readIssue(number, options = {}) {
          const wanted = issueNumber(number);
          return answer('readIssue', options, (): Reading<Issue> => {
            const issue = simulation.issue(wanted);
            if (!issue) return { failure: missingIssue(wanted) };
            const failure = incompleteRead(issue, 'repository.issue');
            return failure ? { failure } : { value: issue };
          });
        },
        async readIssues(numbers, options = {}) {
          const wanted = issueNumbers(numbers);
          const read = (): Reading<readonly IssueLookup[]> => {
            const found = wanted.map((number) => ({ number, issue: simulation.issue(number) }));
            const failure = incompleteReads(
              found.map(({ issue }, index) => ({ issue, path: `repository.issue${index}` }))
            );
            return failure ? { failure } : { value: found };
          };
          return answer('readIssues', options, read, issueQueryCost(wanted.length));
        },
      };
      return { github, http: null, close: async () => closing.abort() };
    },
  };
}
