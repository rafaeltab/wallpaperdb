import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Capture, captureGitHub } from '../../src/capture/index.js';
import { capturedProject } from '../../src/capture/operations.js';
import { type GitHubTester, httpDriver, startGitHubTester } from '../../src/index.js';
import { holdWhatTheCaptureReads } from './capture-repository.js';
import { startUnstackingGitHub, type UnstackingGitHub } from './unstacking-github.js';

export const token = 'capture-test-token-0123456789';

interface Scenario {
  readonly tester: GitHubTester;
  readonly github: UnstackingGitHub;
  readonly directory: string;
  /** Captures the simulated GitHub the way the script captures the real one. */
  capture(): Promise<readonly string[]>;
  stored(name: string): Promise<Capture>;
}

/** Stands a private simulated repository in for the capture repository on the real GitHub. */
export async function withCaptureRepository(
  run: (scenario: Scenario) => Promise<void>,
  unstackStatus?: number
) {
  const project = { owner: 'octocat', number: capturedProject.number };
  const tester = await startGitHubTester({ driver: httpDriver(), token, project });
  const github = await startUnstackingGitHub(tester, unstackStatus);
  const directory = await mkdtemp(join(tmpdir(), 'github-captures-'));
  const { baseUrl } = github;
  holdWhatTheCaptureReads(tester, 'octocat');
  try {
    await run({
      tester,
      github,
      directory,
      capture: () =>
        captureGitHub({ baseUrl, token, owner: 'octocat', repository: 'demo', directory }),
      stored: async (name) => JSON.parse(await readFile(join(directory, name), 'utf8')),
    });
  } finally {
    await rm(directory, { recursive: true });
    await github.close();
    await tester.stop();
  }
}
