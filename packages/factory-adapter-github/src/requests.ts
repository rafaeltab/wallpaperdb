import { answer, type Answered } from './content-reads.js';
import { cliRequest } from './cli-requests.js';
import { requestBudget, type RequestClock } from './request-budget.js';
import type { Dispatch, Refused } from './request-dispatch.js';
import type { RateResponse } from './request-process.js';
import { GitHubAdapterError } from './errors.js';
import {
  budgetResponses,
  sdkRequest,
  withLogin,
  type GitHubAccess,
  type SdkCall,
  type SdkOperation,
  type SendOptions,
} from './sdk-requests.js';

export interface MutationGuard<Name extends SdkOperation, Value> {
  readonly operation: Name;
  readonly call: SdkCall<Name, Value>;
  accepts(answer: Answered<Value>): boolean;
}

interface Guard<Observed> {
  readonly read: Dispatch<Observed>;
  accepts(observed: Observed): boolean;
}

type Priority = 'work' | 'background';

const skipped = Symbol('skipped');

/** One owner for the factory process's GitHub traffic. Other clients remain outside this budget. */
export function githubRequests(config: {
  project: string;
  directory: string;
  signal: AbortSignal;
  github: GitHubAccess;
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
  let bootstrap: Promise<Refused | undefined> | undefined;
  let mutationActive = false;
  const discoverQuota = async () => {
    const reservation = budget.reserve([], 0);
    const result = await withLogin(
      config.github,
      (github, options) => github.readRateLimit(options),
      config.signal
    );
    const listed: RateResponse[] = result.ok
      ? Object.entries(result.value.resources).map(([resource, { limit, remaining, resetAt }]) => ({
          status: 200,
          resource,
          limit,
          remaining,
          reset: Date.parse(resetAt),
        }))
      : [];
    const responses = [...budgetResponses(result, false), ...listed];
    const costs = new Map(responses.flatMap(({ resource }) => (resource ? [[resource, 0]] : [])));
    budget.complete(reservation, responses, costs, result.ok);
    return result.ok ? undefined : result;
  };
  const waitForQuotaDiscovery = (signal: AbortSignal) => {
    // The owner runs discovery, so cancelling a caller only ends its wait.
    bootstrap ??= discoverQuota().finally(() => {
      bootstrap = undefined;
    });
    const pendingBootstrap = bootstrap;
    return new Promise<Refused | undefined>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      pendingBootstrap.then(
        (refused) => {
          signal.removeEventListener('abort', abort);
          resolve(refused);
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
      const refused = await waitForQuotaDiscovery(signal);
      if (refused) return dispatch.withoutQuota(refused);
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
    const settlement = await send(signal, probe).catch((error: unknown) => {
      budget.complete(reservation, [], new Map(), false);
      throw error;
    });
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
  const read = async (args: readonly string[], signal?: AbortSignal, priority: Priority = 'work') =>
    request(cliRequest(config.project, args), signal, priority);
  return Object.assign(read, {
    guardedMutation: async <
      Write extends SdkOperation,
      Written,
      Read extends SdkOperation,
      Observed,
    >(
      name: Write,
      call: SdkCall<Write, Written>,
      signal: AbortSignal,
      guard: MutationGuard<Read, Observed>
    ) => {
      const mutation = sdkRequest(config.github, name, call);
      const observation = sdkRequest(config.github, guard.operation, guard.call);
      if (!mutation.mutation || observation.mutation)
        throw new GitHubAdapterError({ message: 'Expected a mutation guarded by a read' });
      const outcome = await request(mutation, signal, 'work', false, {
        read: observation,
        accepts: (observed) => guard.accepts(answer(observed)),
      });
      return outcome === skipped ? undefined : outcome;
    },
    send: <Name extends SdkOperation, Value>(
      name: Name,
      call: SdkCall<Name, Value>,
      { signal, priority = 'work', singlePage }: SendOptions = {}
    ) => request(sdkRequest(config.github, name, call, singlePage), signal, priority),
    startupRead: <Name extends SdkOperation, Value>(
      name: Name,
      call: SdkCall<Name, Value>,
      signal: AbortSignal
    ) => request(sdkRequest(config.github, name, call), signal, 'work', true),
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
