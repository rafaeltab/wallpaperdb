import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  createGitHub,
  type GitHub,
  type GitHubResult,
  type Repository,
} from '@wallpaperdb/github-sdk';
import {
  type Capture,
  type CapturedOperation,
  capturedCalls,
  readCaptures,
} from '../../src/capture/index.js';
import { capturedProject } from '../../src/capture/operations.js';

/** Answers the SDK with the captured answers, in the order GitHub gave them. */
async function withReplayedCapture<Outcome>(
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

export interface RepositoryAnswer {
  readonly data: { readonly repository: Repository };
}

export interface QuotaAnswer {
  readonly limit: number;
  readonly used: number;
  readonly remaining: number;
  readonly reset: number;
}

export interface RateLimitAnswer {
  readonly resources: Readonly<Record<string, QuotaAnswer>>;
  readonly rate: QuotaAnswer;
}

export const operations = Object.keys(capturedCalls) as CapturedOperation[];

/** The capture of an operation stored with the package. */
export async function stored(operation: CapturedOperation): Promise<Capture> {
  const capture = (await readCaptures()).find((candidate) => candidate.operation === operation);
  if (!capture) throw new Error(`No capture of ${operation} is stored.`);
  return capture;
}

/** The repository and token scopes the stored captures were taken of. */
export async function captureRepository() {
  const [{ response }] = (await stored('readRepository')).exchanges;
  const { owner, name } = (response.body as RepositoryAnswer).data.repository;
  return {
    target: {
      owner: owner.login,
      repository: name,
      project: { owner: owner.login, number: capturedProject.number },
    },
    scopes: response.headers['x-oauth-scopes'].split(', '),
  };
}

/** What the SDK reports when GitHub answers an operation the way its stored capture holds. */
export async function replayed(operation: CapturedOperation): Promise<GitHubResult<unknown>> {
  const { target } = await captureRepository();
  return withReplayedCapture(await stored(operation), target, capturedCalls[operation]);
}
