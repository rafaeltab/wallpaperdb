import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { simulatedGitHub } from '@wallpaperdb/factory-test-fixtures';
import { type GitHubTester, sdkDriver } from '@wallpaperdb/github-tester';
import { githubRequests } from '../../src/index.js';

export const noon = Date.UTC(2026, 10, 7, 12);

export interface Scenario {
  github: GitHubTester;
  stop: AbortController;
  elapsed(): number;
  open(login?: 'logged-out'): ReturnType<typeof githubRequests>;
}

/** Runs work against request owners on a simulated GitHub whose clock only the owners advance. */
export async function withRequestOwner(work: (scenario: Scenario) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'factory-sdk-requests-'));
  const github = await simulatedGitHub({ driver: sdkDriver(), now: noon });
  const stop = new AbortController();
  const owners: ReturnType<typeof githubRequests>[] = [];
  let now = noon;
  const clock = {
    now: () => now,
    wait: async (milliseconds: number, signal: AbortSignal) => {
      signal.throwIfAborted();
      now += milliseconds;
      github.advanceTime(milliseconds);
    },
  };
  try {
    await work({
      github,
      stop,
      elapsed: () => now - noon,
      open(login) {
        const owner = githubRequests({
          project: directory,
          directory: join(directory, 'state'),
          signal: stop.signal,
          github: login ?? github.github,
          clock,
        });
        owners.push(owner);
        return owner;
      },
    });
  } finally {
    stop.abort();
    await Promise.all(owners.map((owner) => owner.drain()));
    await rm(directory, { recursive: true, force: true });
    await github.stop();
  }
}

/** The operations the simulated GitHub was sent, in order. */
export const sent = (github: GitHubTester) => github.requests().map(({ operation }) => operation);
