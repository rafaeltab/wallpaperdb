import type { Stack } from '@wallpaperdb/github-sdk';
import { answered } from './content-reads.js';
import { requireTaken, type SdkSend } from './sdk-requests.js';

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

export async function writeStack(
  send: SdkSend,
  members: readonly number[],
  signal?: AbortSignal,
  existingStack?: number
) {
  requireTaken(
    existingStack === undefined
      ? await send('createStack', (create, options) => create(members, options), { signal })
      : await send(
          'addPullRequestsToStack',
          (add, options) => add(existingStack, members, options),
          { signal }
        )
  );
}
