/** Why Asset can't deliver something now. Only `pending` and `unavailable` can change by waiting. */
export type DeliveryProblem =
  | { readonly kind: 'pending' | 'unavailable'; readonly retryAfterSeconds?: number }
  | { readonly kind: 'uninspectable' | 'failed' | 'unsupported' | 'missing' };

/** A download that Asset didn't deliver. */
export class DeliveryError extends Error {
  readonly problem: DeliveryProblem;
  constructor(message: string, problem: DeliveryProblem) {
    super(message);
    this.name = 'DeliveryError';
    this.problem = problem;
  }
}

/** Asset documents these names in docs/problems. */
const documented: Readonly<Record<string, DeliveryProblem['kind']>> = {
  'metadata-pending': 'pending',
  'processing-unavailable': 'unavailable',
  'source-uninspectable': 'uninspectable',
  'inspection-failed': 'failed',
  'processing-failed': 'failed',
  'unsupported-rendition': 'unsupported',
  'output-limit-exceeded': 'unsupported',
  'asset-not-found': 'missing',
};

/** An ingress or network failure names no problem, and is temporary unless it blames the request. */
function undocumented(status: number | undefined): DeliveryProblem['kind'] {
  if (status === 404) return 'missing';
  return status !== undefined && status >= 400 && status < 500 && status !== 429
    ? 'unsupported'
    : 'unavailable';
}

export function deliveryProblem(response?: {
  readonly status: number;
  /** The `type` URL of the problem document. */
  readonly type?: string;
  readonly retryAfterSeconds?: number;
}): DeliveryProblem {
  const name = /([^/]+)\.md$/.exec(response?.type ?? '')?.[1] ?? '';
  const kind = documented[name] ?? undocumented(response?.status);
  return kind === 'pending' || kind === 'unavailable'
    ? { kind, retryAfterSeconds: response?.retryAfterSeconds }
    : { kind };
}
