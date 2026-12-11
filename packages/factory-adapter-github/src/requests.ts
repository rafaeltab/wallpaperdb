import { z } from 'zod';
import { requestBudget, type RequestClock } from './request-budget.js';
import { requestProcess, type RateResponse } from './request-process.js';
import { graphqlDiagnostic } from './request-diagnostics.js';
import { GitHubAdapterError } from './errors.js';

export interface GitHubProbedResponse {
  value: unknown;
  oauthScopes?: RateResponse['oauthScopes'];
}

export interface MutationGuard {
  readonly read: readonly string[];
  accepts(value: unknown): boolean;
}

type RequestResult = GitHubProbedResponse & { skipped?: true };

const repository = 'repos/rafaeltab/wallpaperdb';
const startupRequests = {
  repository: ['api', repository],
  issues: ['api', `${repository}/issues?per_page=1`],
  pulls: ['api', `${repository}/pulls?per_page=1`],
  actions: ['api', `${repository}/actions/runs?per_page=1`],
  project: [
    'api',
    'graphql',
    '-f',
    'query=query FactoryStartupProject { user(login: "rafaeltab") { projectV2(number: 7) { viewerCanUpdate items(first: 1) { totalCount } } } }',
  ],
} as const;
export type StartupPermissionProbe = keyof typeof startupRequests;

const rate = z.object({
  cost: z.number().int().nonnegative().safe(),
  limit: z.number().int().positive().safe(),
  remaining: z.number().int().nonnegative().safe(),
  resetAt: z.string().datetime(),
});
const quota = z.object({
  limit: z.number().int().nonnegative().safe(),
  remaining: z.number().int().nonnegative().safe(),
  reset: z.number().int().nonnegative().safe(),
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
  return { graphql, mutation, names, baseEstimate };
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

/** One owner for the factory process's GitHub traffic. Other clients remain outside this budget. */
export function githubRequests(config: {
  project: string;
  directory: string;
  signal: AbortSignal;
  clock?: RequestClock;
}) {
  const budget = requestBudget(config.directory, config.clock);
  type Entry = {
    args: readonly string[];
    signal: AbortSignal;
    priority: 'work' | 'background';
    probe: boolean;
    guard?: MutationGuard;
    resolve: (value: RequestResult) => void;
    reject: (error: unknown) => void;
    abort: () => void;
  };
  const queue: Entry[] = [];
  const running = new Set<Promise<void>>();
  let backgroundActive = 0;
  let bootstrap: Promise<void> | undefined;
  let mutationActive = false;
  const discoverQuota = async () => {
    const reservation = budget.reserve([], 0);
    const result = await requestProcess(config.project, ['api', 'rate_limit'], config.signal);
    const parsed = z.object({ resources: z.record(quota) }).safeParse(result.value);
    const responses: RateResponse[] = parsed.success
      ? Object.entries(parsed.data.resources).map(([resource, value]) => ({
          status: 200,
          resource,
          ...value,
          reset: value.reset * 1000,
        }))
      : [];
    const costs = new Map(
      [...responses, ...result.responses]
        .filter((r) => r.resource)
        .map((r) => [r.resource ?? 'core', 0])
    );
    budget.complete(
      reservation,
      [...result.responses, ...responses],
      costs,
      result.code === 0 && !result.failure
    );
    if (!parsed.success || result.code !== 0 || result.failure) throw failure(result);
  };
  const waitForQuotaDiscovery = (signal: AbortSignal) => {
    // The owner runs discovery, so cancelling a caller only ends its wait.
    bootstrap ??= discoverQuota().finally(() => {
      bootstrap = undefined;
    });
    const pendingBootstrap = bootstrap;
    return new Promise<void>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      pendingBootstrap.then(
        () => {
          signal.removeEventListener('abort', abort);
          resolve();
        },
        (error) => {
          signal.removeEventListener('abort', abort);
          reject(error);
        }
      );
      if (signal.aborted) abort();
    });
  };
  const quotaAllowsDispatch = (names: readonly string[], mutation: boolean) =>
    budget.known(names) && budget.dispatchReady(names, mutation);
  const execute = async (entry: Entry): Promise<RequestResult> => {
    const { args, signal } = entry;
    const { graphql, mutation, names, baseEstimate } = describeRequest(args);
    await budget.wait(names, signal, mutation);
    if (!budget.known(names)) {
      await waitForQuotaDiscovery(signal);
      if (!budget.known(names))
        throw new GitHubAdapterError({ message: 'GitHub quota metadata is unavailable' });
      await budget.wait(names, signal, mutation);
    }
    const request = prepareRequest(args, graphql);
    if (entry.guard) {
      // Check inside the mutation's queue slot, after its pacing wait.
      const observed = await execute({ ...entry, args: entry.guard.read, guard: undefined });
      if (!entry.guard.accepts(observed.value) || !quotaAllowsDispatch(names, mutation))
        return { value: undefined, skipped: true };
      signal.throwIfAborted();
    }
    // Reserve before dispatch. An interrupted process retains this conservative responsibility.
    const estimate = args.includes('--paginate') ? 1000 : baseEstimate;
    // The bounded startup reads share hard quota and backoff. Their samples
    // update the remaining budget without taking the first scheduler cycle's turn.
    const reservation = entry.probe
      ? budget.reserve([], 0)
      : budget.reserve(names, estimate, mutation);
    const result = await requestProcess(config.project, request, signal);
    const { value, accounting, charged, success, secondary, graphErrors } = accountRequestResult(
      result,
      names,
      estimate,
      entry.probe
    );
    budget.complete(reservation, accounting, charged, success);
    if (!success) throw failure({ ...result, limited: result.limited || secondary }, graphErrors);
    return { value, oauthScopes: result.responses.at(-1)?.oauthScopes };
  };
  const pump = () => {
    while (running.size < 4) {
      const eligible = (entry: Entry) => !mutationActive || !mutating(entry.args);
      const work = queue.findIndex((entry) => entry.priority === 'work' && eligible(entry));
      const index =
        work >= 0
          ? work
          : backgroundActive < 2
            ? queue.findIndex((entry) => entry.priority === 'background' && eligible(entry))
            : -1;
      if (index < 0) return;
      const [entry] = queue.splice(index, 1);
      if (!entry) return;
      entry.signal.removeEventListener('abort', entry.abort);
      if (entry.priority === 'background') backgroundActive++;
      const mutation = mutating(entry.args);
      if (mutation) mutationActive = true;
      const pending = execute(entry)
        .then(entry.resolve, entry.reject)
        .finally(() => {
          running.delete(pending);
          if (mutation) mutationActive = false;
          if (entry.priority === 'background') backgroundActive--;
          pump();
        });
      running.add(pending);
    }
  };
  const request = (
    args: readonly string[],
    caller: AbortSignal | undefined,
    priority: 'work' | 'background',
    probe = false,
    guard?: MutationGuard
  ): Promise<RequestResult> => {
    const signal = caller ? AbortSignal.any([config.signal, caller]) : config.signal;
    if (signal.aborted) return Promise.reject(signal.reason);
    if (queue.length >= 128)
      return Promise.reject(new GitHubAdapterError({ message: 'GitHub request queue is full' }));
    return new Promise((resolve, reject) => {
      const entry: Entry = {
        args,
        signal,
        priority,
        probe,
        guard,
        resolve,
        reject,
        abort: () => {
          const index = queue.indexOf(entry);
          if (index < 0) return;
          queue.splice(index, 1);
          reject(signal.reason);
        },
      };
      signal.addEventListener('abort', entry.abort, { once: true });
      queue.push(entry);
      pump();
    });
  };
  const read = async (
    args: readonly string[],
    signal?: AbortSignal,
    priority: 'work' | 'background' = 'work'
  ) => (await request(args, signal, priority)).value;
  return Object.assign(read, {
    guardedMutation: async (args: readonly string[], signal: AbortSignal, guard: MutationGuard) => {
      if (!mutating(args) || mutating(guard.read))
        throw new GitHubAdapterError({ message: 'Expected a mutation guarded by a read' });
      return !(await request(args, signal, 'work', false, guard)).skipped;
    },
    startupRead: (probe: StartupPermissionProbe, signal: AbortSignal) =>
      request(startupRequests[probe], signal, 'work', true),
    cycleReady: budget.cycleReady,
    waitForCycle: budget.waitForCycle,
    // Composition cancels the owner first, then joins process exit and durable accounting.
    // An interrupted Effect alone does not wait for the underlying Promise to finish.
    drain: async () => {
      while (running.size) await Promise.all(running);
      await bootstrap?.catch(() => undefined);
    },
  });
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

function failure(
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
