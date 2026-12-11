import type { RateLimit } from './rate-limit.js';
import type { Repository } from './repository.js';

export interface ProjectReference {
  readonly owner: string;
  readonly number: number;
}

export interface GitHubConfig {
  /** REST root, such as `https://api.github.com`. GraphQL is served from `graphql` below it. */
  readonly baseUrl: string;
  readonly token: string;
  readonly owner: string;
  readonly repository: string;
  readonly project: ProjectReference;
}

export interface CallOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

/** Each fact is `null` when GitHub did not send it with the response. */
export interface QuotaFacts {
  readonly resource: string | null;
  readonly limit: number | null;
  readonly remaining: number | null;
  readonly used: number | null;
  readonly resetAt: string | null;
  readonly retryAfterSeconds: number | null;
  readonly graphqlCost: number | null;
}

/** `null` when GitHub did not report scopes, as for tokens that carry no OAuth scopes header. */
export type TokenScopes = readonly string[] | null;

export type GitHubFailure =
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'malformed-response'; readonly message: string }
  | { readonly kind: 'unclassified'; readonly status: number | null; readonly message: string };

export interface ResponseFacts {
  readonly quota: QuotaFacts;
  readonly scopes: TokenScopes;
}

export type GitHubResult<Value> =
  | ({ readonly ok: true; readonly value: Value } & ResponseFacts)
  | ({ readonly ok: false; readonly failure: GitHubFailure } & ResponseFacts);

export interface GitHub {
  readRepository(options?: CallOptions): Promise<GitHubResult<Repository>>;
  readRateLimit(options?: CallOptions): Promise<GitHubResult<RateLimit>>;
}
