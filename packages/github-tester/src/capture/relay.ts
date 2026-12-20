import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { RecordedHttpRequest } from '../contract.js';
import { receiveRequest } from '../http-driver/http-request.js';
import type { RecordedExchange } from './contract.js';

export interface RecordingRelay {
  readonly baseUrl: string;
  /** Every exchange GitHub answered, in the order the requests arrived. */
  exchanges(): readonly RecordedExchange[];
  close(): Promise<void>;
}

/** Headers that belong to one connection, which the relay's own connections set for themselves. */
const connectionHeaders = new Set([
  'connection',
  'content-encoding',
  'content-length',
  'host',
  'keep-alive',
  'transfer-encoding',
]);

function withoutConnectionHeaders(headers: Readonly<Record<string, string>>) {
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => !connectionHeaders.has(name))
  );
}

/**
 * Passes each request on to GitHub unchanged and records it with GitHub's answer. Pointing the SDK
 * at the relay records exactly what the SDK puts on the wire.
 */
export async function startRecordingRelay(githubBaseUrl: string): Promise<RecordingRelay> {
  const github = githubBaseUrl.replace(/\/+$/, '');
  const recorded: RecordedExchange[] = [];

  async function exchange(request: RecordedHttpRequest): Promise<RecordedExchange> {
    const response = await fetch(`${github}${request.path}`, {
      method: request.method,
      headers: withoutConnectionHeaders(request.headers),
      body: request.body.length > 0 ? request.body : undefined,
      redirect: 'manual',
    });
    return {
      request,
      response: {
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: await response.text(),
      },
    };
  }

  const server = createServer((incoming, outgoing) => {
    void receiveRequest(incoming)
      .then(exchange)
      .then(
        (answered) => {
          recorded.push(answered);
          const { status, headers, body } = answered.response;
          outgoing.writeHead(status, withoutConnectionHeaders(headers));
          outgoing.end(body);
        },
        // GitHub did not answer, so the SDK is left without an answer as well.
        () => incoming.socket.destroy()
      );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!isTcpAddress(address)) throw new Error('The recording relay is not listening on TCP');
  const { port } = address;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    exchanges: () => [...recorded],
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function isTcpAddress(address: string | AddressInfo | null): address is AddressInfo {
  return typeof address === 'object' && address !== null;
}
