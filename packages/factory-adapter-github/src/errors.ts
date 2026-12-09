import { Data } from 'effect';

export class GitHubAdapterError extends Data.TaggedError('GitHubAdapterError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}
