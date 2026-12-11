import type {
  GitHubDsl,
  GitHubSimulation,
  OperationName,
  RecordedRequest,
  Refusal,
  SimulatedTarget,
} from './contract.js';
import { createQuotaLedger } from './quota.js';
import { createRepositoryState } from './repository-state.js';
import { UnsupportedByGitHubTester } from './unsupported.js';

const operations = {
  readRepository: { api: 'graphql', resource: 'graphql', cost: 1 },
  readRateLimit: { api: 'rest', resource: 'core', cost: 0 },
} as const satisfies Record<OperationName, Pick<RecordedRequest, 'api' | 'resource' | 'cost'>>;

/** How GitHub reports an exhausted primary quota on each API. */
const quotaRefusals = {
  graphql: { status: 200, graphqlErrorType: 'RATE_LIMITED' },
  rest: { status: 403, graphqlErrorType: null },
} as const satisfies Record<RecordedRequest['api'], Pick<Refusal, 'status' | 'graphqlErrorType'>>;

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
  const repository = createRepositoryState(
    target.owner,
    target.repository,
    new Date(nowMs).toISOString()
  );
  const recorded: RecordedRequest[] = [];
  const unsupportedFeatures: string[] = [];
  let scopes: readonly string[] | null = ['repo', 'project'];

  function unsupported(feature: string) {
    unsupportedFeatures.push(feature);
    return new UnsupportedByGitHubTester([feature]);
  }

  return {
    protocol: {
      target,
      receive(operation) {
        const { api, resource, cost } = operations[operation];
        const record = (charged: number) =>
          recorded.push({
            operation,
            api,
            resource,
            cost: charged,
            at: new Date(nowMs).toISOString(),
          });
        const charged = quota.charge(resource, cost);
        if (!charged) {
          record(0);
          return {
            kind: 'refused',
            refusal: {
              failure: 'primary-quota-exhausted',
              message: 'API rate limit exceeded for user ID 1.',
              facts: { quota: quota.snapshot(resource), scopes, graphqlCost: null },
              ...quotaRefusals[api],
            },
          };
        }
        record(cost);
        return {
          kind: 'answered',
          admission: { quota: charged, scopes, graphqlCost: api === 'graphql' ? cost : null },
        };
      },
      repository: repository.read,
      rateLimit() {
        const resources = quota.snapshots();
        return { resources, rate: resources.core };
      },
      unsupported,
    },
    dsl: {
      updateRepository: repository.update,
      setDefaultBranch: repository.setDefaultBranch,
      setTokenScopes(granted) {
        scopes = granted === null ? null : [...granted];
      },
      setQuota: quota.set,
      advanceTime(milliseconds) {
        if (!(milliseconds >= 0)) throw new RangeError('The tester clock only moves forward.');
        nowMs += milliseconds;
      },
      requests: () => [...recorded],
    },
    verifySupported() {
      if (unsupportedFeatures.length > 0) throw new UnsupportedByGitHubTester(unsupportedFeatures);
    },
  };
}
