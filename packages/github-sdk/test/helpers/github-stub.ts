import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createGitHub, type GitHub } from '../../src/index.js';

export interface StubbedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

export interface StubbedResponse {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: string;
  /** Sends the headers and body so far, then never completes the response. */
  readonly stalled?: boolean;
  /** Sends the headers and body so far, then closes the connection. */
  readonly dropped?: boolean;
  /** How long to wait before answering. */
  readonly delayMs?: number;
}

/**
 * `hang` keeps the request open without answering until the stub closes. `drop` closes the
 * connection without answering.
 */
export type StubbedReply = StubbedResponse | 'hang' | 'drop';

export interface GitHubStub {
  readonly baseUrl: string;
  readonly github: GitHub;
  readonly requests: readonly StubbedRequest[];
}

export function gitHubAt(baseUrl: string): GitHub {
  return createGitHub({
    baseUrl,
    token: 'stub-token',
    owner: 'octo-org',
    repository: 'demo',
    project: { owner: 'octo-org', number: 7 },
  });
}

export function json(
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
  status = 200
): StubbedResponse {
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
    body: JSON.stringify(body),
  };
}

/** Serves scripted responses over loopback HTTP so tests control exactly what GitHub answers. */
export async function withGitHubStub(
  reply: (request: StubbedRequest) => StubbedReply,
  run: (stub: GitHubStub) => Promise<void>
): Promise<void> {
  const requests: StubbedRequest[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const received = {
        method: request.method ?? '',
        path: request.url ?? '',
        headers: request.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(received);
      const scripted = reply(received);
      if (scripted === 'hang') return;
      if (scripted === 'drop') return void request.socket.destroy();
      // biome-ignore lint/plugin/noTestSetTimeout: a late answer is what timeout tests exercise.
      setTimeout(() => {
        response.writeHead(scripted.status ?? 200, scripted.headers);
        if (scripted.dropped) response.write(scripted.body, () => request.socket.destroy());
        else if (scripted.stalled) response.write(scripted.body);
        else response.end(scripted.body);
      }, scripted.delayMs ?? 0);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await run({ baseUrl, requests, github: gitHubAt(baseUrl) });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
