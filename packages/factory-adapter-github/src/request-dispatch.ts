import type { GitHubResult } from '@wallpaperdb/github-sdk';

/** The quota facts one GitHub response carried, as the request budget records them. */
export interface RateResponse {
  status: number;
  resource?: string;
  limit?: number;
  remaining?: number;
  reset?: number;
  retryAfter?: string;
}

export type Refused = Extract<GitHubResult<never>, { ok: false }>;

export interface Settlement<Value> {
  readonly responses: readonly RateResponse[];
  readonly charged: ReadonlyMap<string, number>;
  readonly success: boolean;
  deliver(): Value;
}

export interface Plan<Value> {
  readonly resources: readonly string[];
  readonly estimate: number;
  prepare(): (signal: AbortSignal, probe: boolean) => Promise<Settlement<Value>>;
}

export interface Dispatch<Value> {
  readonly mutation: boolean;
  plan(): Plan<Value>;
  withoutQuota(refused: Refused): Value;
}
