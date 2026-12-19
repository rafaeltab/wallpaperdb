import { readFile } from 'node:fs/promises';
import { createGitHub, type Repository } from '@wallpaperdb/github-sdk';
import { expect, it } from 'vitest';
import { capturedCalls, readCaptures, runCapture, secretsIn } from '../src/capture/index.js';
import { functionalDetailTests } from './helpers/tags.js';

async function capturedRepository(): Promise<Repository> {
  const capture = (await readCaptures()).find(({ operation }) => operation === 'readRepository');
  const body = capture?.exchanges[0].response.body as { data: { repository: Repository } };
  return body.data.repository;
}

it(
  'a capture is stored for every SDK operation, and for nothing else',
  functionalDetailTests,
  async () => {
    const stored = (await readCaptures()).map(({ operation }) => operation);

    expect(stored).toEqual(Object.keys(capturedCalls).sort());
  }
);

it('every stored capture holds at least one exchange', functionalDetailTests, async () => {
  const empty = (await readCaptures()).filter(({ exchanges }) => exchanges.length === 0);

  expect(empty).toEqual([]);
});

it(
  'no stored capture holds a credential or an identifying address',
  functionalDetailTests,
  async () => {
    const found = (await readCaptures()).flatMap((capture) =>
      secretsIn(capture).map((secret) => `${capture.operation}: ${secret}`)
    );

    expect(found).toEqual([]);
  }
);

it('every stored request has its credentials redacted', functionalDetailTests, async () => {
  const credentials = (await readCaptures()).flatMap(({ exchanges }) =>
    exchanges.map(({ request }) => request.headers.authorization)
  );

  expect(new Set(credentials)).toEqual(new Set(['Bearer <redacted>']));
});

it('the stored captures were taken from a private repository', functionalDetailTests, async () => {
  expect(await capturedRepository()).toMatchObject({ visibility: 'PRIVATE', isPrivate: true });
});

it(
  'the README names the repository the captures were taken from',
  functionalDetailTests,
  async () => {
    const readme = await readFile(new URL('../../README.md', import.meta.url), 'utf8');

    const repositoriesNamed = readme.match(/`[\w.-]+\/[\w.-]+`/g);
    expect(repositoriesNamed).toContain(`\`${(await capturedRepository()).nameWithOwner}\``);
  }
);

it('a test cannot reach the real GitHub', functionalDetailTests, async () => {
  const github = createGitHub({
    baseUrl: 'https://api.github.com',
    token: 'not-a-token',
    owner: 'octocat',
    repository: 'demo',
    project: { owner: 'octocat', number: 1 },
  });

  expect(await github.readRateLimit()).toMatchObject({
    ok: false,
    failure: {
      kind: 'unavailable',
      message: 'A test tried to reach api.github.com. Tests reach only the loopback interface.',
    },
  });
});

it(
  'the capture script cannot reach the real GitHub from a test',
  functionalDetailTests,
  async () => {
    const reported: string[] = [];

    const exitCode = await runCapture(
      { GITHUB_CAPTURE_TOKEN: 'not-a-token', GITHUB_CAPTURE_REPOSITORY: 'octocat/demo' },
      (line) => reported.push(line)
    );

    expect(exitCode).toBe(1);
    expect(reported).toEqual([
      'octocat/demo could not be read: unavailable (A test tried to reach api.github.com. Tests reach only the loopback interface.)',
    ]);
  }
);
