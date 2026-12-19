import type { Stack } from '@wallpaperdb/github-sdk';
import { answered } from './content-reads.js';
import type { SdkSend } from './sdk-requests.js';

type Gh = (args: string[], signal?: AbortSignal) => Promise<unknown>;
const endpoint = 'repos/rafaeltab/wallpaperdb/stacks';

export async function readStackMembership(
  send: SdkSend,
  pr: number,
  signal?: AbortSignal
): Promise<readonly Stack[]> {
  return answered(
    await send('readPullRequestStacks', (read, options) => read(pr, options), {
      signal,
      singlePage: true,
    })
  );
}

type StackMerge = {
  number: number;
  branch: string;
  head: string;
  mergedAt: string;
};

export async function readStackLanding(send: SdkSend, merge: StackMerge, signal?: AbortSignal) {
  const [stack, ...others] = await readStackMembership(send, merge.number, signal);
  return stack !== undefined && others.length === 0 && mergedPrefix(stack, merge);
}

function mergedPrefix(stack: Stack, merge: StackMerge) {
  const index = stack.pull_requests.findIndex(({ number }) => number === merge.number);
  const member = stack.pull_requests[index];
  const mergeTime = Date.parse(merge.mergedAt);
  // GitHub lands a contiguous prefix onto the stack base. Higher PRs can remain open.
  return (
    stack.base.ref === merge.branch &&
    member?.head.sha === merge.head &&
    member.merged_at === merge.mergedAt &&
    stack.pull_requests
      .slice(0, index + 1)
      .every(
        (layer) =>
          layer.state === 'closed' && layer.merged_at && Date.parse(layer.merged_at) <= mergeTime
      )
  );
}

export function writeStack(
  gh: Gh,
  members: readonly number[],
  signal?: AbortSignal,
  existingStack?: number
) {
  const path = existingStack === undefined ? endpoint : `${endpoint}/${existingStack}/add`;
  return gh(
    [
      'api',
      '--method',
      'POST',
      path,
      ...members.flatMap((number) => ['-F', `pull_requests[]=${number}`]),
    ],
    signal
  );
}
