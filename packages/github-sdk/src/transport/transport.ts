import type { CallOptions, GitHubConfig, GitHubFailure } from '../contract.js';

export interface TransportRequest {
  readonly method: 'GET' | 'PATCH' | 'POST';
  /** Relative to the configured base URL. */
  readonly path: string;
  readonly body?: unknown;
}

export type Exchange =
  | {
      readonly answered: true;
      readonly status: number;
      readonly headers: Headers;
      readonly text: string;
    }
  | {
      readonly answered: false;
      readonly failure: GitHubFailure;
      /** Present when GitHub's headers arrived before the exchange failed. */
      readonly headers: Headers | null;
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

export type Transport = (request: TransportRequest, call: CallScope) => Promise<Exchange>;

function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.cause instanceof Error ? `${error.message}: ${error.cause.message}` : error.message;
}

function abortSignal(caller: AbortSignal | undefined, deadline: AbortSignal | undefined) {
  if (caller && deadline) return AbortSignal.any([caller, deadline]);
  return caller ?? deadline;
}

function failureOf(
  error: unknown,
  caller: AbortSignal | undefined,
  deadline: AbortSignal | undefined
): GitHubFailure {
  if (caller?.aborted) return { kind: 'cancelled' };
  if (deadline?.aborted) return { kind: 'timeout' };
  return { kind: 'unavailable', message: describe(error) };
}

function encode(request: TransportRequest, headers: Readonly<Record<string, string>>) {
  if (request.body === undefined) return { method: request.method, headers };
  return {
    method: request.method,
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(request.body),
  };
}

export function createTransport(config: GitHubConfig): Transport {
  const base = new URL(`${config.baseUrl.replace(/\/+$/, '')}/`);
  const headers = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${config.token}`,
    'user-agent': config.userAgent ?? 'github-sdk',
    'x-github-api-version': '2022-11-28',
  };

  return async (request, { signal, deadline }) => {
    let response: Response | undefined;
    try {
      response = await fetch(new URL(request.path, base), {
        ...encode(request, headers),
        signal: abortSignal(signal, deadline),
      });
      const text = await response.text();
      return { answered: true, status: response.status, headers: response.headers, text };
    } catch (error) {
      return {
        answered: false,
        failure: failureOf(error, signal, deadline),
        headers: response?.headers ?? null,
      };
    }
  };
}
