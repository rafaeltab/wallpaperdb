import type {
  GitHubFailure,
  GitHubResult,
  Issue,
  ItemRead,
  ItemSelection,
  ResponseFacts,
  SelectedIssuesAndPullRequests,
  SelectedPullRequest,
} from '@wallpaperdb/github-sdk';
import { refusalError, type SdkSend } from './sdk-requests.js';
import { GitHubAdapterError } from './errors.js';

export const contentBatchSize = 20;

export class UnreadItem extends Error {
  constructor(
    readonly reason: GitHubFailure['kind'],
    { message, cause }: Error
  ) {
    super(message, { cause });
  }
}

/** What a read found of each item, by number. An item that could not be read holds its error. */
export type Contents<Value> = ReadonlyMap<number, Value | Error>;

export type Answered<Value> = Extract<GitHubResult<Value>, { ok: true }>;

export function answer<Value>(result: GitHubResult<Value>): Answered<Value> {
  if (result.ok) return result;
  throw refusalError(result);
}

export const answered = <Value>(result: GitHubResult<Value>): Value => answer(result).value;

function contents<Value>(
  items: readonly ItemRead<Value>[],
  { quota, scopes }: ResponseFacts
): [number, Value | Error][] {
  const error = (failure: GitHubFailure) =>
    new UnreadItem(failure.kind, refusalError({ ok: false, failure, quota, scopes }));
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

export function selectedContents<
  IssueField extends keyof Issue,
  PullField extends keyof SelectedPullRequest,
>(result: Answered<SelectedIssuesAndPullRequests<IssueField, PullField>>) {
  const { issues, pullRequests, branches, defaultBranch } = result.value;
  return {
    issues: new Map(contents(issues, result)),
    pullRequests: new Map(contents(pullRequests, result)),
    branches,
    defaultBranch,
  };
}

export async function readSelection<
  IssueField extends keyof Issue = never,
  PullField extends keyof SelectedPullRequest = never,
>(
  send: SdkSend,
  selection: ItemSelection<IssueField, PullField>,
  signal?: AbortSignal,
  projectFields?: readonly string[]
) {
  return selectedContents(
    answer(
      await send(
        'selectIssuesAndPullRequests',
        (select, options) => select(selection, { ...options, projectFields }),
        { signal }
      )
    )
  );
}

export function issueContents<Field extends keyof Issue>(
  send: SdkSend,
  numbers: readonly number[],
  { fields, projectFields }: { fields: readonly Field[]; projectFields?: readonly string[] },
  signal: AbortSignal
): Promise<Contents<Pick<Issue, Field>>> {
  return inBatches(numbers, async (batch) => [
    ...(await readSelection(send, { issues: { numbers: batch, fields } }, signal, projectFields))
      .issues,
  ]);
}

export function pullRequestContents<Field extends keyof SelectedPullRequest>(
  send: SdkSend,
  numbers: readonly number[],
  fields: readonly Field[],
  signal: AbortSignal
): Promise<Contents<Pick<SelectedPullRequest, Field>>> {
  return inBatches(numbers, async (batch) => [
    ...(await readSelection(send, { pullRequests: { numbers: batch, fields } }, signal))
      .pullRequests,
  ]);
}

export async function issueContent<Field extends keyof Issue>(
  send: SdkSend,
  number: number,
  fields: readonly Field[],
  signal?: AbortSignal,
  projectFields?: readonly string[]
): Promise<Pick<Issue, Field>> {
  const selection = { issues: { numbers: [number], fields } };
  return contentOf((await readSelection(send, selection, signal, projectFields)).issues, number);
}

export async function pullRequestContent<Field extends keyof SelectedPullRequest>(
  send: SdkSend,
  number: number,
  fields: readonly Field[],
  signal?: AbortSignal
): Promise<Pick<SelectedPullRequest, Field>> {
  const selection = { pullRequests: { numbers: [number], fields } };
  return contentOf((await readSelection(send, selection, signal)).pullRequests, number);
}

export async function blockerIsOpen(
  send: SdkSend,
  number: number,
  signal?: AbortSignal
): Promise<boolean> {
  const wanted = { numbers: [number], fields: ['state'] } as const;
  const found = await readSelection(send, { issues: wanted, pullRequests: wanted }, signal);
  const issue = found.issues.get(number);
  const { state } =
    issue instanceof UnreadItem && issue.reason === 'not-found'
      ? contentOf(found.pullRequests, number)
      : contentOf(found.issues, number);
  if (state === 'MERGED')
    throw new GitHubAdapterError({ message: 'A merged pull request is not a prerequisite issue' });
  return state === 'OPEN';
}
