import type { GraphqlErrorDetail } from '@wallpaperdb/github-sdk';
import type {
  FailureScope,
  OperationName,
  RecordedRequest,
  Refusal,
  ScriptedFailure,
} from './contract.js';
import type { UnsupportedByGitHubTester } from './unsupported.js';

type Api = RecordedRequest['api'];
type ScriptedRefusal = Omit<Refusal, 'facts'> & {
  /** Whether GitHub's API produced the answer, so that it carries quota facts and token scopes. */
  readonly reportsQuota: boolean;
};

/** A scripted failure resolved into what GitHub does with the request. */
export type Disruption =
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'timing-out' }
  | { readonly kind: 'refused'; readonly refusal: ScriptedRefusal }
  | { readonly kind: 'graphql-errors'; readonly errors: readonly GraphqlErrorDetail[] }
  | { readonly kind: 'page-claims-more-results' };

export interface ScriptedDisruption {
  readonly failure: ScriptedFailure;
  readonly disruption: Disruption;
}

export interface FailureScript {
  add(failure: ScriptedFailure, scope: FailureScope): void;
  clear(): void;
  /** Uses up one application of the first script that applies to the request. */
  take(operation: OperationName): ScriptedDisruption | null;
}

interface Rule extends ScriptedDisruption {
  readonly operation: OperationName | undefined;
  remaining: number;
}

const statusRefusals: ReadonlyMap<number, Pick<ScriptedRefusal, 'failure' | 'message'>> = new Map([
  [401, { failure: 'authentication', message: 'Bad credentials' }],
  [403, { failure: 'permission', message: 'Resource not accessible by personal access token' }],
  [404, { failure: 'not-found', message: 'Not Found' }],
  [422, { failure: 'validation-rejected', message: 'Validation Failed' }],
]);

function statusRefusal(status: number): ScriptedRefusal | null {
  const serverError = Number.isInteger(status) && status >= 500 && status <= 599;
  const described = serverError
    ? ({ failure: 'server-error', message: 'Server Error' } as const)
    : statusRefusals.get(status);
  if (!described) return null;
  return {
    ...described,
    status,
    errors: [],
    retryAfterSeconds: null,
    graphqlErrorType: null,
    reportsQuota: status !== 401 && !serverError,
  };
}

function secondaryRateLimit(retryAfterSeconds: number | undefined): ScriptedRefusal {
  if (
    retryAfterSeconds !== undefined &&
    !(Number.isInteger(retryAfterSeconds) && retryAfterSeconds >= 0)
  ) {
    throw new RangeError(`GitHub cannot ask to retry after ${retryAfterSeconds} seconds.`);
  }
  return {
    failure: 'secondary-rate-limit',
    status: 403,
    message:
      'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.',
    errors: [],
    retryAfterSeconds: retryAfterSeconds ?? null,
    graphqlErrorType: null,
    reportsQuota: true,
  };
}

/** The SDK reads either sign as a rate limit, which has its own scripts and quota settings. */
function reportsRateLimit({ type, message }: { type?: string; message: string }): boolean {
  return type === 'RATE_LIMITED' || /secondary rate limit|abuse detection/i.test(message);
}

const cursorPagedLists: ReadonlySet<OperationName> = new Set([
  'listIssues',
  'listPullRequests',
  'listProjectItems',
]);

export function createFailureScript(
  apiOf: (operation: OperationName) => Api,
  unsupported: (feature: string) => UnsupportedByGitHubTester
): FailureScript {
  let rules: Rule[] = [];

  function graphqlErrors(
    errors: Extract<ScriptedFailure, { kind: 'graphql-errors' }>['errors'],
    operation: OperationName | undefined
  ): Disruption {
    if (errors.length === 0) {
      throw new RangeError('A scripted GraphQL failure needs at least one error.');
    }
    if (operation && apiOf(operation) === 'rest') {
      throw unsupported(`GraphQL errors from the REST operation ${operation}`);
    }
    if (errors.some(reportsRateLimit)) throw unsupported('a rate limit scripted as GraphQL errors');
    return {
      kind: 'graphql-errors',
      errors: errors.map(({ type, message, path }) => ({
        type: type ?? null,
        message,
        path: path ? [...path] : null,
        locations: null,
        extensions: null,
      })),
    };
  }

  function disruptionOf(
    failure: ScriptedFailure,
    operation: OperationName | undefined
  ): Disruption {
    switch (failure.kind) {
      case 'unavailable':
      case 'timing-out':
        return { kind: failure.kind };
      case 'secondary-rate-limit':
        return { kind: 'refused', refusal: secondaryRateLimit(failure.retryAfterSeconds) };
      case 'http-status': {
        const refusal = statusRefusal(failure.status);
        if (!refusal) throw unsupported(`answering with HTTP ${failure.status}`);
        return { kind: 'refused', refusal };
      }
      case 'graphql-errors':
        return graphqlErrors(failure.errors, operation);
      case 'page-claims-more-results':
        if (operation && !cursorPagedLists.has(operation)) {
          throw unsupported(`a page that claims more results from ${operation}`);
        }
        return { kind: failure.kind };
    }
  }

  const applies = (rule: Rule, operation: OperationName) =>
    (rule.operation === undefined || rule.operation === operation) &&
    (rule.disruption.kind !== 'graphql-errors' || apiOf(operation) === 'graphql') &&
    (rule.disruption.kind !== 'page-claims-more-results' || cursorPagedLists.has(operation));

  return {
    add(failure, { operation, times = 1 }) {
      if (!(times === Number.POSITIVE_INFINITY || (Number.isInteger(times) && times > 0))) {
        throw new RangeError(`A script cannot fail ${times} requests.`);
      }
      const disruption = disruptionOf(failure, operation);
      rules.push({ failure: structuredClone(failure), disruption, operation, remaining: times });
    },
    clear() {
      rules = [];
    },
    take(operation) {
      const rule = rules.find((candidate) => applies(candidate, operation));
      if (!rule) return null;
      rule.remaining -= 1;
      if (rule.remaining === 0) rules = rules.filter((kept) => kept !== rule);
      return rule;
    },
  };
}
