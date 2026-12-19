import type { GitHub } from '@wallpaperdb/github-sdk';
import type { RecordedHttpRequest } from '../contract.js';

export type CapturedOperation = keyof GitHub;

/** One HTTP exchange as it crossed the wire, credentials included. It is never stored. */
export interface RecordedExchange {
  readonly request: RecordedHttpRequest;
  readonly response: {
    readonly status: number;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
  };
}

/** A body is the decoded JSON, the text when it is not JSON, or `null` when there is none. */
export interface CapturedExchange {
  readonly request: {
    readonly method: string;
    readonly path: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: unknown;
  };
  readonly response: {
    readonly status: number;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: unknown;
  };
}

/** What the SDK sent and GitHub answered for one operation, with secrets removed. */
export interface Capture {
  readonly operation: CapturedOperation;
  readonly exchanges: readonly CapturedExchange[];
}
