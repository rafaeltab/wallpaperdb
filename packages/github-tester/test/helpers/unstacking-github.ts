import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { receiveRequest } from '../../src/http-driver/http-request.js';
import type { GitHubTester, RecordedHttpRequest } from '../../src/index.js';

const unstackPath = /^\/repos\/[^/]+\/[^/]+\/stacks\/(\d+)\/unstack$/;

/** Headers that belong to one connection, which each connection sets for itself. */
const connectionHeaders = [
  'connection',
  'content-length',
  'host',
  'keep-alive',
  'transfer-encoding',
];

function withoutConnectionHeaders(headers: Readonly<Record<string, string>>) {
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => !connectionHeaders.includes(name))
  );
}

export interface UnstackingGitHub {
  readonly baseUrl: string;
  unstacked(): readonly number[];
  close(): Promise<void>;
}

export async function startUnstackingGitHub(
  tester: GitHubTester,
  status = 204
): Promise<UnstackingGitHub> {
  const { baseUrl = '', token = '' } = tester.http ?? {};
  const asked: number[] = [];

  async function passOn({ method, path, headers, body }: RecordedHttpRequest) {
    const answer = await fetch(`${baseUrl}${path}`, {
      method,
      headers: withoutConnectionHeaders(headers),
      body: body.length > 0 ? body : undefined,
    });
    return {
      status: answer.status,
      headers: withoutConnectionHeaders(Object.fromEntries(answer.headers)),
      body: await answer.text(),
    };
  }

  async function answer(request: RecordedHttpRequest) {
    const [, stack] = unstackPath.exec(request.path) ?? [];
    if (request.method !== 'POST' || stack === undefined) return passOn(request);
    if (request.headers.authorization !== `Bearer ${token}`) {
      return { status: 401, headers: {}, body: '' };
    }
    asked.push(Number(stack));
    if (status === 204) tester.dissolveStack(Number(stack));
    return { status, headers: {}, body: '' };
  }

  const server = createServer((incoming, outgoing) => {
    void receiveRequest(incoming)
      .then(answer)
      .then(
        (answered) => {
          outgoing.writeHead(answered.status, answered.headers);
          outgoing.end(answered.body);
        },
        // The fake server did not answer, so the script is left without an answer as well.
        () => incoming.socket.destroy()
      );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    unstacked: () => [...asked],
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
