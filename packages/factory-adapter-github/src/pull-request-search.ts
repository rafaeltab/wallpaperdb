import type { PullRequestSelection, SelectedPullRequest } from '@wallpaperdb/github-sdk';
import { answered } from './content-reads.js';
import type { SdkSend } from './sdk-requests.js';

const searchLimit = 30;

export async function matchingPullRequests<Field extends keyof SelectedPullRequest>(
  send: SdkSend,
  filter: Pick<PullRequestSelection<Field>, 'head' | 'base'>,
  fields: readonly Field[],
  signal?: AbortSignal
): Promise<readonly Pick<SelectedPullRequest, Field>[]> {
  const result = await send(
    'selectPullRequests',
    (select, options) => select({ ...options, ...filter, fields, limit: searchLimit }),
    { signal, singlePage: true }
  );
  return answered(result).pullRequests;
}
