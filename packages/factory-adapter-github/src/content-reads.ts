import type {
  GitHubFailure,
  GitHubResult,
  Issue,
  ItemRead,
  ResponseFacts,
  SelectedPullRequest,
} from '@wallpaperdb/github-sdk';
import { refusalError, type SdkSend } from './sdk-requests.js';
import { GitHubAdapterError } from './errors.js';

export const contentBatchSize = 20;

/** What a read found of each item, by number. An item that could not be read holds its error. */
export type Contents<Value> = ReadonlyMap<number, Value | Error>;

export function answered<Value>(result: GitHubResult<Value>): Value {
  if (result.ok) return result.value;
  throw refusalError(result);
}

function contents<Value>(
  items: readonly ItemRead<Value>[],
  { quota, scopes }: ResponseFacts
): [number, Value | Error][] {
  const error = (failure: GitHubFailure) => refusalError({ ok: false, failure, quota, scopes });
  return items.map((read) => [read.number, read.ok ? read.item : error(read.failure)]);
}

async function inBatches<Value>(
  numbers: readonly number[],
  read: (batch: readonly number[]) => Promise<readonly [number, Value | Error][]>
): Promise<Contents<Value>> {
  const found = new Map<number, Value | Error>();
  const wanted = [...new Set(numbers)];
  for (let offset = 0; offset < wanted.length; offset += contentBatchSize) {
    const batch = wanted.slice(offset, offset + contentBatchSize);
    const items = await read(batch).catch((cause: unknown) =>
      batch.map((number): [number, Error] => [
        number,
        cause instanceof Error
          ? cause
          : new GitHubAdapterError({ message: 'GitHub content read failed', cause }),
      ])
    );
    for (const [number, value] of items) found.set(number, value);
  }
  return found;
}

export function contentOf<Value>(contents: Contents<Value>, number: number): Value {
  const value = contents.get(number);
  if (value === undefined) throw new GitHubAdapterError({ message: 'Missing project content' });
  if (value instanceof Error) throw value;
  return value;
}

export function issueContents<Field extends keyof Issue>(
  send: SdkSend,
  numbers: readonly number[],
  { fields, projectFields }: { fields: readonly Field[]; projectFields?: readonly string[] },
  signal: AbortSignal
): Promise<Contents<Pick<Issue, Field>>> {
  return inBatches(numbers, async (batch) => {
    const result = await send(
      'selectIssuesAndPullRequests',
      (select, options) =>
        select({ issues: { numbers: batch, fields } }, { ...options, projectFields }),
      { signal }
    );
    return contents(answered(result).issues, result);
  });
}

export function pullRequestContents<Field extends keyof SelectedPullRequest>(
  send: SdkSend,
  numbers: readonly number[],
  fields: readonly Field[],
  signal: AbortSignal
): Promise<Contents<Pick<SelectedPullRequest, Field>>> {
  return inBatches(numbers, async (batch) => {
    const result = await send(
      'selectIssuesAndPullRequests',
      (select, options) => select({ pullRequests: { numbers: batch, fields } }, options),
      { signal }
    );
    return contents(answered(result).pullRequests, result);
  });
}
