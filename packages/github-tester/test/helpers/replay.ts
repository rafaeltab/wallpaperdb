import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createGitHub, type GitHub } from '@wallpaperdb/github-sdk';
import type { Capture } from '../../src/capture/index.js';
import { capturedProject } from '../../src/capture/operations.js';

/** Answers the SDK with the captured answers, in the order GitHub gave them. */
export async function withReplayedCapture<Outcome>(
  capture: Capture,
  target: { readonly owner: string; readonly repository: string },
  run: (github: GitHub) => Promise<Outcome>
): Promise<Outcome> {
  const answers = capture.exchanges.map(({ response }) => response);
  const server = createServer((request, response) => {
    request.resume();
    const answer = answers.shift();
    if (!answer) {
      response.writeHead(500).end(JSON.stringify({ message: 'The capture holds no more answers' }));
      return;
    }
    response.writeHead(answer.status, answer.headers);
    response.end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const github = createGitHub({
    ...target,
    baseUrl: `http://127.0.0.1:${port}`,
    token: 'replay-token',
    project: { owner: target.owner, number: capturedProject.number },
  });
  try {
    return await run(github);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
