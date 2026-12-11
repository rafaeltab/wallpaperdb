import type {
  CallOptions,
  GitHub,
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

function responseFacts({ quota, scopes, graphqlCost }: Admission): ResponseFacts {
  return {
    quota: {
      resource: quota.resource,
      limit: quota.limit,
      remaining: quota.remaining,
      used: quota.used,
      resetAt: instant(quota.resetAtSeconds),
      retryAfterSeconds: null,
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

/** Implements the SDK's interface directly from the model, without any transport. */
export function sdkDriver(): ProtocolDriver {
  return {
    name: 'sdk',
    async connect(simulation) {
      function answer<Value>(
        operation: OperationName,
        options: CallOptions,
        read: () => Value
      ): GitHubResult<Value> {
        if (options.signal?.aborted) {
          return { ok: false, failure: { kind: 'cancelled' }, ...noResponseFacts };
        }
        const outcome = simulation.receive(operation);
        if (outcome.kind === 'refused') {
          const { failure, status, message, facts } = outcome.refusal;
          return {
            ok: false,
            failure: { kind: failure, status, message },
            ...(facts ? responseFacts(facts) : noResponseFacts),
          };
        }
        return { ok: true, value: read(), ...responseFacts(outcome.admission) };
      }

      const github: GitHub = {
        readRepository: async (options = {}) =>
          answer('readRepository', options, simulation.repository),
        readRateLimit: async (options = {}) =>
          answer('readRateLimit', options, () => rateLimit(simulation.rateLimit())),
      };
      return { github, http: null, close: async () => {} };
    },
  };
}
