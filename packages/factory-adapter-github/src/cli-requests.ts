import { z } from 'zod';
import type { Dispatch } from './request-dispatch.js';
import { graphqlDiagnostic } from './request-diagnostics.js';
import { requestProcess, type RateResponse } from './request-process.js';
import { GitHubAdapterError } from './errors.js';

export interface GitHubProbedResponse {
  value: unknown;
  oauthScopes?: RateResponse['oauthScopes'];
}

const rate = z.object({
  cost: z.number().int().nonnegative().safe(),
  limit: z.number().int().positive().safe(),
  remaining: z.number().int().nonnegative().safe(),
  resetAt: z.string().datetime(),
});
const object = z.record(z.unknown());
const jsonFields = new Set(
  'number,state,author,url,body,labels,title,comments,headRefOid,headRefName,baseRefName,baseRefOid,mergeable,isDraft,isCrossRepository,statusCheckRollup,projectItems,closingIssuesReferences'.split(
    ','
  )
);

const mutating = (args: readonly string[]) =>
  args[0] === 'api'
    ? args.some((a) => ['POST', 'PATCH', 'PUT', 'DELETE'].includes(a))
    : ['comment', 'edit'].includes(args[1]);

function validateRequestArgs(args: readonly string[], api: boolean) {
  if (
    !api &&
    !(
      (args[0] === 'issue' && ['view', 'list', 'comment'].includes(args[1])) ||
      (args[0] === 'pr' && ['view', 'list', 'edit'].includes(args[1]))
    )
  )
    throw new GitHubAdapterError({ message: 'Unsupported budgeted GitHub operation' });
  const fields = args.indexOf('--json');
  if (fields >= 0 && args[fields + 1].split(',').some((field) => !jsonFields.has(field)))
    throw new GitHubAdapterError({ message: 'Unaccounted GitHub CLI selection' });
}

function describeRequest(args: readonly string[]) {
  const api = args[0] === 'api',
    graphql = api && args[1] === 'graphql';
  validateRequestArgs(args, api);
  const mutation = mutating(args);
  const names = api
    ? [graphql ? 'graphql' : args[1].startsWith('search/') ? 'search' : 'core']
    : mutation
      ? ['graphql', 'core']
      : ['graphql'];
  const baseEstimate = graphql ? 10 : api ? 1 : 2;
  return { graphql, names, baseEstimate };
}

function prepareRequest(args: readonly string[], graphql: boolean) {
  const request = [...args];
  if (!graphql) return request;
  const queryIndex = request.findIndex((a) => a.startsWith('query='));
  if (queryIndex < 0) throw new GitHubAdapterError({ message: 'Explicit GraphQL query required' });
  const query = request[queryIndex].slice('query='.length);
  const operation = /^\s*query\b(?:\s+\w+)?\s*(?:\([^{}]*\))?\s*\{/.exec(query);
  if (!operation || query.includes('factoryRateLimit'))
    throw new GitHubAdapterError({ message: 'Unsupported GraphQL quota selection' });
  const at = operation[0].length;
  request[queryIndex] =
    'query=' +
    query.slice(0, at) +
    ' factoryRateLimit: rateLimit { cost limit remaining resetAt } ' +
    query.slice(at);
  return request;
}

export function cliRequest(
  project: string,
  args: readonly string[]
): Dispatch<GitHubProbedResponse> {
  return {
    mutation: mutating(args),
    plan() {
      const { graphql, names, baseEstimate } = describeRequest(args);
      const estimate = args.includes('--paginate') ? 1000 : baseEstimate;
      return {
        resources: names,
        estimate,
        prepare() {
          const request = prepareRequest(args, graphql);
          return async (signal, probe) => {
            const result = await requestProcess(project, request, signal);
            const { value, accounting, charged, success, secondary, graphErrors } =
              accountRequestResult(result, names, estimate, probe);
            return {
              responses: accounting,
              charged,
              success,
              deliver() {
                if (!success)
                  throw requestFailure(
                    { ...result, limited: result.limited || secondary },
                    graphErrors
                  );
                return { value, oauthScopes: result.responses.at(-1)?.oauthScopes };
              },
            };
          };
        },
      };
    },
  };
}

type RequestProcessResult = Awaited<ReturnType<typeof requestProcess>>;

function stripRequestQuota(response: unknown) {
  let exact = 0,
    exactPages = 0,
    malformed = false;
  const strip = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(strip);
    const root = object.safeParse(value);
    if (!root.success) return value;
    const data = object.safeParse(root.data.data);
    if (!data.success || !Object.hasOwn(data.data, 'factoryRateLimit')) return value;
    const parsed = rate.safeParse(data.data.factoryRateLimit);
    if (!parsed.success) malformed = true;
    else {
      exact += parsed.data.cost;
      exactPages++;
    }
    const clean = { ...data.data };
    delete clean.factoryRateLimit;
    return { ...root.data, data: clean };
  };
  return { value: strip(response), exact, exactPages, malformed };
}

function requestCharges(
  result: RequestProcessResult,
  names: readonly string[],
  estimate: number,
  { exact, exactPages, malformed }: ReturnType<typeof stripRequestQuota>
) {
  const costs = new Map<string, number>();
  for (const response of result.responses) {
    if (!response.resource) continue;
    const charge = response.resource === 'graphql' ? 2 : 1;
    costs.set(response.resource, (costs.get(response.resource) ?? 0) + charge);
  }
  if (exactPages) costs.set('graphql', exact);
  if (result.failure || malformed)
    for (const name of names) costs.set(name, Math.max(estimate, costs.get(name) ?? 0));
  return costs;
}

function requestGraphErrors(value: unknown) {
  const errors = z
    .object({
      errors: z
        .array(z.object({ type: z.string().optional(), message: z.string().optional() }))
        .optional(),
    })
    .safeParse(value);
  return errors.success ? (errors.data.errors ?? []) : [];
}

function rateLimitedResponses(result: RequestProcessResult, secondary: boolean) {
  return (secondary || (result.limited && result.code !== 0)) &&
    !result.responses.some(
      (response) => response.remaining === 0 || [403, 429].includes(response.status)
    )
    ? [...result.responses, { status: 429 }]
    : result.responses;
}

function accountingResponses(
  result: RequestProcessResult,
  responses: readonly RateResponse[],
  secondary: boolean,
  probe: boolean
) {
  // A confirmed authorization failure must not throttle independent reads.
  if (!probe || !result.diagnostics.includes('permissions') || result.limited || secondary)
    return responses;
  return responses.map((response) =>
    response.status === 403 && response.remaining !== 0 && !response.retryAfter
      ? { ...response, status: 200 }
      : response
  );
}

function accountRequestResult(
  result: RequestProcessResult,
  names: readonly string[],
  estimate: number,
  probe: boolean
) {
  const quota = stripRequestQuota(result.value);
  const costs = requestCharges(result, names, estimate, quota);
  const graphErrors = requestGraphErrors(quota.value);
  const secondary = graphErrors.some(
    (error) =>
      error.type === 'RATE_LIMITED' ||
      /secondary rate limit|abuse detection/i.test(error.message ?? '')
  );
  const responses = rateLimitedResponses(result, secondary);
  const success = result.code === 0 && !result.failure && !quota.malformed && !graphErrors.length;
  const accounting = accountingResponses(result, responses, secondary, probe);
  const charged = probe
    ? new Map(accounting.flatMap(({ resource }) => (resource ? [[resource, 0]] : [])))
    : costs;
  return { value: quota.value, accounting, charged, success, secondary, graphErrors };
}

export function requestFailure(
  result: RequestProcessResult,
  errors: readonly { type?: string; message?: string }[] = []
) {
  const diagnostics = new Set([
    ...result.diagnostics,
    ...errors.slice(0, 16).map(graphqlDiagnostic),
  ]);
  if (result.limited) diagnostics.add('rate-limit');
  return new GitHubAdapterError({
    message: 'GitHub request failed',
    cause: {
      code: result.code,
      failure: result.failure,
      rateLimited: result.limited,
      diagnostics: diagnostics.size ? [...diagnostics] : ['unclassified-provider-error'],
      responses: result.responses.map(({ status, resource, remaining, reset, retryAfter }) => ({
        status,
        resource,
        remaining,
        reset,
        retryAfter,
      })),
    },
  });
}
