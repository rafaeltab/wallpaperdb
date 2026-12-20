import type { ValidationErrorDetail } from '@wallpaperdb/github-sdk';
import type { WriteRejection } from '../../contract.js';
import type { RestAnswer } from './rest-api.js';

/** GitHub serves this many entries of a list when the request does not say how many. */
const defaultPageSize = 30;
const largestPageSize = 100;

/** What GitHub answers for something it does not have, documented at `documentation`. */
export const notFoundAt = (documentation: string): RestAnswer => ({
  status: 404,
  body: { message: 'Not Found', documentation_url: documentation, status: '404' },
});

const withoutAbsentFacts = (error: ValidationErrorDetail) =>
  Object.fromEntries(Object.entries(error).filter(([, fact]) => fact !== null));

export function refusalBody(
  status: number,
  message: string,
  errors: readonly ValidationErrorDetail[],
  documentation: string
) {
  return {
    message,
    ...(errors.length > 0 ? { errors: errors.map(withoutAbsentFacts) } : {}),
    documentation_url: documentation,
    status: String(status),
  };
}

export const rejectedAt = (
  documentation: string,
  { status, message, errors }: WriteRejection
): RestAnswer => ({ status, body: refusalBody(status, message, errors, documentation) });

function positive(text: string | null, otherwise: number): number {
  const number = Number(text ?? otherwise);
  return Number.isInteger(number) && number > 0 ? number : otherwise;
}

/** The pages GitHub announces beside one page of a list, or nothing when one page holds it all. */
function pageLinks(
  list: string,
  query: string,
  { page, size, total }: { readonly page: number; readonly size: number; readonly total: number }
): string | undefined {
  const last = Math.max(1, Math.ceil(total / size));
  const announced = [
    ...(page > 1 ? [['prev', page - 1] as const] : []),
    ...(page < last ? [['next', page + 1] as const] : []),
    ...(page === last ? [] : [['last', last] as const]),
    ...(page > 1 ? [['first', 1] as const] : []),
  ];
  if (announced.length === 0) return undefined;
  const address = `${list}${list.includes('?') ? '&' : '?'}per_page=${size}${query}`;
  return announced
    .map(([relation, number]) => `<${address}&page=${number}>; rel="${relation}"`)
    .join(', ');
}

/**
 * The page of a list of `total` entries that the request at `url` asks for. `list` is the address
 * GitHub announces the other pages at, with what it carries before the page size, and `query`
 * what those addresses carry after it.
 */
export function pageOf(url: URL, list: string, total: number, query = '') {
  const size = Math.min(
    largestPageSize,
    positive(url.searchParams.get('per_page'), defaultPageSize)
  );
  const page = positive(url.searchParams.get('page'), 1);
  return {
    slice: <Entry>(entries: readonly Entry[]) => entries.slice((page - 1) * size, page * size),
    link: pageLinks(list, query, { page, size, total }),
  };
}
