import type { CallOptions, GitHubResult } from './contract.js';
import { type CallScope, startCall } from './transport.js';

export interface Page<Entry, Cursor> {
  readonly entries: readonly Entry[];
  /** Where the next page starts. `null` after the last page. */
  readonly next: Cursor | null;
}

export interface PageBounds {
  readonly pageSize: number;
  readonly limit: number;
}

/** GitHub serves at most this many entries of a list in one answer. */
const largestPage = 100;

export function pageBounds(pageSize = largestPage, limit = Number.POSITIVE_INFINITY): PageBounds {
  if (!(Number.isInteger(pageSize) && pageSize >= 1 && pageSize <= largestPage)) {
    throw new RangeError(`A page holds between 1 and ${largestPage} entries, not ${pageSize}.`);
  }
  if (!(limit === Number.POSITIVE_INFINITY || (Number.isInteger(limit) && limit >= 1))) {
    throw new RangeError(`A limit is a positive integer, not ${limit}.`);
  }
  return { pageSize, limit };
}

/**
 * Reads a list page after page, each with a request of its own, until GitHub has no further page
 * or `limit` entries are read. A page that cannot be read fails the whole read, so the result is
 * never a shorter list. It reports the facts of the last answer and the query cost of them all.
 * The timeout of `options` covers every page.
 */
export async function readPages<Cursor, Read extends Page<unknown, Cursor>>(
  first: Cursor,
  { pageSize, limit }: PageBounds,
  options: CallOptions,
  read: (cursor: Cursor, size: number, call: CallScope) => Promise<GitHubResult<Read>>
): Promise<
  GitHubResult<{ readonly entries: readonly Read['entries'][number][]; readonly last: Read }>
> {
  const entries: Read['entries'][number][] = [];
  let spent: number | null = null;
  let cursor = first;
  const call = startCall(options);
  for (;;) {
    const page = await read(cursor, Math.min(pageSize, limit - entries.length), call);
    const cost = page.quota.graphqlCost;
    spent = cost === null ? spent : (spent ?? 0) + cost;
    const facts = { quota: { ...page.quota, graphqlCost: spent }, scopes: page.scopes };
    if (!page.ok) return { ok: false, failure: page.failure, ...facts };
    entries.push(...page.value.entries);
    const { next } = page.value;
    if (next === null || entries.length >= limit) {
      return { ok: true, value: { entries: entries.slice(0, limit), last: page.value }, ...facts };
    }
    if (page.value.entries.length === 0) {
      const message = 'GitHub announced a further page after one that holds nothing';
      return { ok: false, failure: { kind: 'incomplete-read', message }, ...facts };
    }
    cursor = next;
  }
}
