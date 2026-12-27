import { Data } from 'effect';
export class SourceFailure extends Data.TaggedError('SourceFailure')<{
  readonly operation: string;
  readonly cause: unknown;
  /** Set when a deadline, capacity budget or shutdown ended the work, not an input fault. */
  readonly bound?: 'deadline' | 'shutdown' | 'capacity';
  /** Set when a processing deadline depended on the picture rather than storage or slots. */
  readonly processingTimeout?: true;
  /** Set when retrying cannot help, such as bytes or facts the processor rejects. */
  readonly persistent?: true;
  /** Set when storage answered that the bytes are absent or reclaimed. */
  readonly missing?: true;
}> {}
