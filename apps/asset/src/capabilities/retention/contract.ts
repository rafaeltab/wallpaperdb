import { Context, Data, type Effect } from 'effect';

export class RetentionFailure extends Data.TaggedError('RetentionFailure')<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

/** Deletes at most one bounded batch of publications published at or before the cutoff and returns
 * how many it deleted. Zero means none remain. Work that is not published is never eligible, except
 * a quarantined capability snapshot that a newer one of the same Asset replaced. */
export class PublishedOutbox extends Context.Service<
  PublishedOutbox,
  { readonly prune: (cutoff: Date) => Effect.Effect<number, RetentionFailure> }
>()('wallpaperdb.asset.retention.PublishedOutbox') {}

export class Retention extends Context.Service<
  Retention,
  { readonly prune: () => Effect.Effect<number, RetentionFailure> }
>()('wallpaperdb.asset.retention.Retention') {}

export class RetentionHealth extends Context.Service<
  RetentionHealth,
  { readonly check: () => Effect.Effect<boolean> }
>()('wallpaperdb.asset.retention.RetentionHealth') {}
