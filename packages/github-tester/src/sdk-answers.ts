import type {
  CallOptions,
  GitHubFailure,
  GitHubResult,
  GraphqlErrorDetail,
} from '@wallpaperdb/github-sdk';
import type { OperationName, Written } from './contract.js';
import type { PageBounds } from './reads.js';

/** What GitHub answers a request with: the value the SDK reports, or the failure it reports. */
export type Reading<Value> = ({ readonly value: Value } | { readonly failure: GitHubFailure }) & {
  /** Errors GitHub lists beside the data it answers with, for what the request asks. */
  readonly errors?: readonly GraphqlErrorDetail[];
  /** Tells an error the SDK reads from the data, which therefore does not fail the read. */
  readonly expects?: (error: GraphqlErrorDetail) => boolean;
};

/** The options of one call. Its deadline starts with the call and covers every request it makes. */
export interface CallScope {
  readonly signal: AbortSignal | undefined;
  readonly deadline: AbortSignal | undefined;
  readonly onAnswer: CallOptions['onAnswer'];
}

export function startCall(options: CallOptions | CallScope): CallScope {
  if ('deadline' in options) return options;
  const { signal, timeoutMs, onAnswer } = options;
  const deadline = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
  return { signal, deadline, onAnswer };
}

/**
 * Makes one request of the simulated GitHub and reports it as the SDK would. `read` is what GitHub
 * answers when it answers, and `cost` replaces the operation's usual cost.
 */
export type Answer = <Value>(
  operation: OperationName,
  options: CallOptions | CallScope,
  read: () => Reading<Value>,
  cost?: number
) => Promise<GitHubResult<Value>>;

export interface Listed<Entry> {
  readonly entries: readonly Entry[];
  /** How many entries the whole list holds. */
  readonly total: number;
}

/**
 * Reads a list as the SDK does: page after page, each with a request of its own, until the list or
 * the limit is reached. Reports the facts of the last answer and the query cost of them all. The
 * timeout of `options` covers every page.
 * `page` is the part of the list GitHub answers one request with.
 */
export async function answerPages<Entry>(
  answer: Answer,
  operation: OperationName,
  options: CallOptions,
  { pageSize, limit }: PageBounds,
  page: (start: number, size: number) => Reading<Listed<Entry>>,
  cost: (size: number) => number | undefined
): Promise<GitHubResult<Listed<Entry>>> {
  const entries: Entry[] = [];
  let spent: number | null = null;
  const call = startCall(options);
  for (;;) {
    const size = Math.min(pageSize, limit - entries.length);
    const read = await answer(operation, call, () => page(entries.length, size), cost(size));
    const charged = read.quota.graphqlCost;
    spent = charged === null ? spent : (spent ?? 0) + charged;
    const facts = { quota: { ...read.quota, graphqlCost: spent }, scopes: read.scopes };
    if (!read.ok) return { ok: false, failure: read.failure, ...facts };
    entries.push(...read.value.entries);
    const { total } = read.value;
    if (entries.length >= Math.min(total, limit)) {
      return { ok: true, value: { entries, total }, ...facts };
    }
  }
}

export function written<Value, Reported>(
  outcome: Written<Value>,
  report: (value: Value) => Reported
): Reading<Reported> {
  if ('value' in outcome) return { value: report(outcome.value) };
  const { status, message, errors } = outcome.rejection;
  return {
    failure:
      status === 404
        ? { kind: 'not-found', status, message }
        : { kind: 'validation-rejected', status, message, errors },
  };
}
