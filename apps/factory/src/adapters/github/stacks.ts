import { z } from 'zod';
import { journalGroup } from '../../platform/index.js';

type Gh = (args: string[], signal?: AbortSignal) => Promise<unknown>;
const endpoint = 'repos/rafaeltab/wallpaperdb/stacks';
const stackList = z.array(journalGroup);

export async function readStackMembership(gh: Gh, pr: number, signal?: AbortSignal) {
  return stackList.parse(await stackMembership(gh, pr, signal));
}

function stackMembership(gh: Gh, pr: number, signal?: AbortSignal) {
  return gh(['api', `${endpoint}?pull_request=${pr}`], signal);
}

const landingStack = journalGroup.extend({
  base: z.object({ ref: z.string() }),
  pull_requests: z.array(
    z.object({
      number: z.number().int().positive(),
      state: z.enum(['open', 'closed']),
      merged_at: z.string().datetime().nullable(),
      head: z.object({ sha: z.string() }),
    })
  ),
});

export async function readStackLanding(
  gh: Gh,
  pr: number,
  head: string,
  mergedAt: string,
  signal?: AbortSignal
) {
  const matches = z.array(z.unknown()).parse(await stackMembership(gh, pr, signal));
  if (matches.length !== 1) return false;
  const stack = landingStack.safeParse(matches[0]);
  return stack.success && mergedPrefix(stack.data, pr, head, mergedAt);
}

function mergedPrefix(
  stack: z.infer<typeof landingStack>,
  pr: number,
  head: string,
  mergedAt: string
) {
  const index = stack.pull_requests.findIndex(({ number }) => number === pr);
  const member = stack.pull_requests[index];
  const mergeTime = Date.parse(mergedAt);
  // GitHub lands a contiguous prefix onto the stack base. Higher PRs can remain open.
  return (
    stack.base.ref === 'main' &&
    member?.head.sha === head &&
    member.merged_at === mergedAt &&
    stack.pull_requests
      .slice(0, index + 1)
      .every(
        (layer) =>
          layer.state === 'closed' && layer.merged_at && Date.parse(layer.merged_at) <= mergeTime
      )
  );
}

export async function readStacks(gh: Gh, numbers: readonly number[], signal?: AbortSignal) {
  const result = new Map<number, z.infer<typeof journalGroup>>();
  for (const number of numbers) {
    const groups = await readStackMembership(gh, number, signal);
    for (const group of groups) if (!result.has(group.number)) result.set(group.number, group);
  }
  return [...result.values()];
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
