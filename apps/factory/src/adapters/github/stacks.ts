import { z } from 'zod';
import { journalGroup } from '../../platform/index.js';

type Gh = (args: string[], signal?: AbortSignal) => Promise<unknown>;
const endpoint = 'repos/rafaeltab/wallpaperdb/stacks';
const stackList = z.array(journalGroup);

export async function readStackMembership(gh: Gh, pr: number, signal?: AbortSignal) {
  return stackList.parse(await gh(['api', `${endpoint}?pull_request=${pr}`], signal));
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
