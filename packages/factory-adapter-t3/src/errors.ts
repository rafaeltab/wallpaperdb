import { Data } from 'effect';

export class T3AdapterError extends Data.TaggedError('T3AdapterError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}
