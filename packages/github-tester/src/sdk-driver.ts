import type {
  CallOptions,
  GitHub,
  GitHubFailure,
  GitHubResult,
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
        read: () => Value
      ): Promise<GitHubResult<Value>> {
        const deadline =
          options.timeoutMs === undefined ? undefined : AbortSignal.timeout(options.timeoutMs);
        if (options.signal?.aborted) return failed({ kind: 'cancelled' });
        const outcome = simulation.receive(operation);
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
          case 'answered': {
            const facts = responseFacts(outcome.admission);
            if (outcome.graphqlErrors.length === 0) return { ok: true, value: read(), ...facts };
            return failed({ kind: 'graphql-errors', errors: outcome.graphqlErrors }, facts);
          }
        }
      }

      const github: GitHub = {
        readRepository: (options = {}) => answer('readRepository', options, simulation.repository),
        readRateLimit: (options = {}) =>
          answer('readRateLimit', options, () => rateLimit(simulation.rateLimit())),
      };
      return { github, http: null, close: async () => closing.abort() };
    },
  };
}
