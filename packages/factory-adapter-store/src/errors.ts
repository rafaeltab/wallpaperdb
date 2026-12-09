import { Data } from 'effect';

export class StoreAdapterError extends Data.TaggedError('StoreAdapterError')<{
  readonly message: string;
}> {}
