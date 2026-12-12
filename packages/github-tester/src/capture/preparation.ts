import type { GitHub } from '@wallpaperdb/github-sdk';
import { describeFailure } from './failures.js';
import { capturedBases, capturedPullRequests, writtenHeads } from './operations.js';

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

export async function prepareWrites(github: GitHub, repository: string): Promise<void> {
  await requireWrittenPullRequests(github, repository);
  const { retargeted } = capturedPullRequests;
  const reset = await github.changePullRequestBase(retargeted, capturedBases.before);
  if (!reset.ok) {
    throw new Error(
      `The base of pull request #${retargeted} could not be reset: ${describeFailure(reset.failure)}`
    );
  }
}
