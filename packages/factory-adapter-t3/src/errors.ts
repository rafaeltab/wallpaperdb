import { Data } from 'effect';

export class T3AdapterError extends Data.TaggedError('T3AdapterError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class ObservationUnknown extends Error {
  readonly _tag = 'ObservationUnknown';
}

export class ModelDeadline extends Error {
  readonly _tag = 'ModelDeadline';
}
