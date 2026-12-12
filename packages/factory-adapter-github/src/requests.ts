import { z } from 'zod';
import { cliRequest, requestFailure } from './cli-requests.js';
import { requestBudget, type RequestClock } from './request-budget.js';
import type { Dispatch } from './request-dispatch.js';
import { requestProcess, type RateResponse } from './request-process.js';
import { GitHubAdapterError } from './errors.js';

export type { GitHubProbedResponse } from './cli-requests.js';

export interface MutationGuard {
  readonly read: readonly string[];
  accepts(value: unknown): boolean;
}

interface Guard<Observed> {
  readonly read: Dispatch<Observed>;
  accepts(observed: Observed): boolean;
}

type Priority = 'work' | 'background';

const skipped = Symbol('skipped');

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

const quota = z.object({
  limit: z.number().int().nonnegative().safe(),
  remaining: z.number().int().nonnegative().safe(),
  reset: z.number().int().nonnegative().safe(),
});

/** One owner for the factory process's GitHub traffic. Other clients remain outside this budget. */
export function githubRequests(config: {
  project: string;
  directory: string;
  signal: AbortSignal;
  clock?: RequestClock;
}) {
  const budget = requestBudget(config.directory, config.clock);
  type Entry = {
    mutation: boolean;
    signal: AbortSignal;
    priority: Priority;
    start: () => Promise<void>;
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
    if (!parsed.success || result.code !== 0 || result.failure) throw requestFailure(result);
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
  const execute = async <Value, Observed>(
    dispatch: Dispatch<Value>,
    signal: AbortSignal,
    probe: boolean,
    guard?: Guard<Observed>
  ): Promise<Value | typeof skipped> => {
    const { mutation } = dispatch;
    const { resources, estimate, prepare } = dispatch.plan();
    await budget.wait(resources, signal, mutation);
    if (!budget.known(resources)) {
      await waitForQuotaDiscovery(signal);
      if (!budget.known(resources))
        throw new GitHubAdapterError({ message: 'GitHub quota metadata is unavailable' });
      await budget.wait(resources, signal, mutation);
    }
    const send = prepare();
    if (guard) {
      // Check inside the mutation's queue slot, after its pacing wait.
      const observed = await execute(guard.read, signal, false);
      if (
        observed === skipped ||
        !guard.accepts(observed) ||
        !quotaAllowsDispatch(resources, mutation)
      )
        return skipped;
      signal.throwIfAborted();
    }
    // Reserve before dispatch. An interrupted process retains this conservative responsibility.
    // The bounded startup reads share hard quota and backoff. Their samples
    // update the remaining budget without taking the first scheduler cycle's turn.
    const reservation = probe
      ? budget.reserve([], 0)
      : budget.reserve(resources, estimate, mutation);
    const settlement = await send(signal, probe);
    budget.complete(reservation, settlement.responses, settlement.charged, settlement.success);
    return settlement.deliver();
  };
  const pump = () => {
    while (running.size < 4) {
      const eligible = (entry: Entry) => !mutationActive || !entry.mutation;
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
      if (entry.mutation) mutationActive = true;
      const pending = entry.start().finally(() => {
        running.delete(pending);
        if (entry.mutation) mutationActive = false;
        if (entry.priority === 'background') backgroundActive--;
        pump();
      });
      running.add(pending);
    }
  };
  function request<Value>(
    dispatch: Dispatch<Value>,
    caller: AbortSignal | undefined,
    priority: Priority,
    probe?: boolean
  ): Promise<Value>;
  function request<Value, Observed>(
    dispatch: Dispatch<Value>,
    caller: AbortSignal | undefined,
    priority: Priority,
    probe: boolean,
    guard: Guard<Observed>
  ): Promise<Value | typeof skipped>;
  function request<Value, Observed>(
    dispatch: Dispatch<Value>,
    caller: AbortSignal | undefined,
    priority: Priority,
    probe = false,
    guard?: Guard<Observed>
  ): Promise<Value | typeof skipped> {
    const signal = caller ? AbortSignal.any([config.signal, caller]) : config.signal;
    if (signal.aborted) return Promise.reject(signal.reason);
    if (queue.length >= 128)
      return Promise.reject(new GitHubAdapterError({ message: 'GitHub request queue is full' }));
    return new Promise((resolve, reject) => {
      const entry: Entry = {
        mutation: dispatch.mutation,
        signal,
        priority,
        start: () => execute(dispatch, signal, probe, guard).then(resolve, reject),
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
  }
  const cli = (args: readonly string[]) => cliRequest(config.project, args);
  const read = async (args: readonly string[], signal?: AbortSignal, priority: Priority = 'work') =>
    (await request(cli(args), signal, priority)).value;
  return Object.assign(read, {
    guardedMutation: async (args: readonly string[], signal: AbortSignal, guard: MutationGuard) => {
      const mutation = cli(args);
      const observation = cli(guard.read);
      if (!mutation.mutation || observation.mutation)
        throw new GitHubAdapterError({ message: 'Expected a mutation guarded by a read' });
      const outcome = await request(mutation, signal, 'work', false, {
        read: observation,
        accepts: (observed) => guard.accepts(observed.value),
      });
      return outcome !== skipped;
    },
    startupRead: (probe: StartupPermissionProbe, signal: AbortSignal) =>
      request(cli(startupRequests[probe]), signal, 'work', true),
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
