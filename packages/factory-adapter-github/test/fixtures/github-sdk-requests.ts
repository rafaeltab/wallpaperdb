import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { simulatedGitHub } from '@wallpaperdb/factory-test-fixtures';
import { type GitHubTester, sdkDriver } from '@wallpaperdb/github-tester';
import { githubRequests } from '../../src/index.js';

type Access = Parameters<typeof githubRequests>[0]['github'];
type Wait = (milliseconds: number, signal: AbortSignal) => Promise<void>;

export interface OwnerOptions {
  /** The SDK client, `'logged-out'`, or a client wrapping the simulated one. */
  readonly github?: Access;
  /** Stops this owner alone. */
  readonly signal?: AbortSignal;
}

export const noon = Date.UTC(2026, 10, 7, 12);

export interface Scenario {
  github: GitHubTester;
  stop: AbortController;
  elapsed(): number;
  /** Moves the owners' clock and the simulated GitHub's clock together. */
  advance(milliseconds: number): void;
  /** Replaces how the owners' clock waits; by default a wait advances it at once. */
  waitWith(wait: Wait): void;
  open(options?: OwnerOptions): ReturnType<typeof githubRequests>;
}

/** Runs work against request owners on a simulated GitHub whose clock only the owners advance. */
export async function withRequestOwner(work: (scenario: Scenario) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'factory-sdk-requests-'));
  const github = await simulatedGitHub({ driver: sdkDriver(), now: noon });
  const stop = new AbortController();
  const owners: ReturnType<typeof githubRequests>[] = [];
  let now = noon;
  const advance = (milliseconds: number) => {
    now += milliseconds;
    github.advanceTime(milliseconds);
  };
  let wait: Wait = async (milliseconds, signal) => {
    signal.throwIfAborted();
    advance(milliseconds);
  };
  const clock = {
    now: () => now,
    wait: (milliseconds: number, signal: AbortSignal) => wait(milliseconds, signal),
  };
  try {
    await work({
      github,
      stop,
      elapsed: () => now - noon,
      advance,
      waitWith(replacement) {
        wait = replacement;
      },
      open(options = {}) {
        const owner = githubRequests({
          project: directory,
          directory: join(directory, 'state'),
          signal: options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal,
          github: options.github ?? github.github,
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
