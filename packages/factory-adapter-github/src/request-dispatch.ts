import type { RateResponse } from './request-process.js';

export interface Settlement<Value> {
  readonly responses: readonly RateResponse[];
  readonly charged: ReadonlyMap<string, number>;
  readonly success: boolean;
  /** Returns what the caller receives, or throws what it is rejected with. */
  deliver(): Value;
}

export interface Plan<Value> {
  readonly resources: readonly string[];
  readonly estimate: number;
  prepare(): (signal: AbortSignal, probe: boolean) => Promise<Settlement<Value>>;
}

/** One GitHub request as the request owner paces it, whichever transport carries it. */
export interface Dispatch<Value> {
  readonly mutation: boolean;
  plan(): Plan<Value>;
}
