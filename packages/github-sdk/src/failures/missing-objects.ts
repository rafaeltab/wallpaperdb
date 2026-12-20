import type { GitHubResult, GraphqlErrorDetail, ResponseFacts } from '../contract.js';

/** GitHub answers `null` for an object it does not have and names it in a `NOT_FOUND` error. */
export function reportsMissing(...path: readonly string[]) {
  return ({ type, path: named }: GraphqlErrorDetail): boolean =>
    type === 'NOT_FOUND' &&
    named?.length === path.length &&
    path.every((field, index) => named[index] === field);
}

/** GitHub answers a query for a missing object with status 200. */
export function notFound<Value>(message: string, facts: ResponseFacts): GitHubResult<Value> {
  const { quota, scopes } = facts;
  return { ok: false, failure: { kind: 'not-found', status: 200, message }, quota, scopes };
}

export function foundOr<Value>(
  read: GitHubResult<Value | null>,
  message: string
): GitHubResult<Value> {
  if (!read.ok) return read;
  const { value, quota, scopes } = read;
  return value === null ? notFound(message, read) : { ok: true, value, quota, scopes };
}
