import type { GitHub } from '@wallpaperdb/github-sdk';
import { describeFailure } from './failures.js';
import {
  capturedBases,
  capturedPullRequests,
  stackedPullRequests,
  writtenHeads,
} from './operations.js';

export interface WrittenRepository {
  /** REST root of the GitHub that holds the repository. */
  readonly baseUrl: string;
  readonly token: string;
  readonly owner: string;
  readonly repository: string;
}

async function requireWrittenPullRequests(github: GitHub, repository: string): Promise<void> {
  const read = await github.readPullRequests(Object.keys(writtenHeads).map(Number));
  if (!read.ok) {
    throw new Error(
      `The pull requests the capture writes to could not be read: ${describeFailure(read.failure)}`
    );
  }
  for (const { number, pullRequest } of read.value) {
    const head = writtenHeads[number];
    if (pullRequest?.state !== 'OPEN' || pullRequest.headRefName !== head) {
      throw new Error(
        `${repository} has no open pull request #${number} from ${head}. The capture writes only to the pull requests opened for it.`
      );
    }
  }
}

/** The SDK does not dissolve a stack, so GitHub is asked to directly. */
async function dissolve(stack: number, target: WrittenRepository): Promise<void> {
  const { baseUrl, token, owner, repository } = target;
  const address = `${baseUrl.replace(/\/+$/, '')}/repos/${owner}/${repository}/stacks/${stack}/unstack`;
  const answer = await fetch(address, {
    method: 'POST',
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'user-agent': 'wallpaperdb-github-sdk',
      'x-github-api-version': '2022-11-28',
    },
  });
  if (answer.status !== 204) {
    throw new Error(`Stack #${stack} could not be dissolved: GitHub answered ${answer.status}.`);
  }
}

async function dissolveCapturedStacks(github: GitHub, target: WrittenRepository): Promise<void> {
  for (const number of stackedPullRequests) {
    const read = await github.readPullRequestStacks(number);
    if (!read.ok) {
      throw new Error(
        `The stacks of pull request #${number} could not be read: ${describeFailure(read.failure)}`
      );
    }
    for (const stack of read.value) await dissolve(stack.number, target);
  }
}

/**
 * Undoes what the last capture wrote, so that this one writes it again: dissolves every stack that
 * holds a pull request the capture stacks, and puts the retargeted pull request back on its base.
 */
export async function prepareWrites(github: GitHub, target: WrittenRepository): Promise<void> {
  await requireWrittenPullRequests(github, `${target.owner}/${target.repository}`);
  await dissolveCapturedStacks(github, target);
  const { retargeted } = capturedPullRequests;
  const reset = await github.changePullRequestBase(retargeted, capturedBases.before);
  if (!reset.ok) {
    throw new Error(
      `The base of pull request #${retargeted} could not be reset: ${describeFailure(reset.failure)}`
    );
  }
}
