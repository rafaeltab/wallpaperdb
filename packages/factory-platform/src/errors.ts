import { Data } from 'effect';

export class DurableStateError extends Data.TaggedError('DurableStateError')<{
  readonly message: string;
}> {}

/** `code` keeps the ENOENT contract callers match on. */
export class MissingDurableRecordError extends Data.TaggedError('MissingDurableRecordError')<{
  readonly message: string;
  readonly code: 'ENOENT';
}> {}

export class ExecutionCycleLockError extends Data.TaggedError('ExecutionCycleLockError')<{
  readonly message: string;
}> {}
