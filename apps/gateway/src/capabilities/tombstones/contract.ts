import { Context, type Effect, Schema } from 'effect';

export class TombstonesUnavailable extends Schema.TaggedError<TombstonesUnavailable>()(
  'TombstonesUnavailable',
  { cause: Schema.Defect() }
) {}

/** A tombstone rejects writes that were still on their way to the catalogue when its subject was
 * deleted, so its age counts from when the catalogue stored it. */
export interface TombstoneStore {
  /** Removes every tombstone stored at or before the instant, and returns how many. A tombstone
   * that changes meanwhile is kept. */
  removeStoredUntil(instant: string): Effect.Effect<number, TombstonesUnavailable>;
  /** Does the same for the records of ended Assets, which outlast the tombstones. */
  removeEndedAssetsUntil(instant: string): Effect.Effect<number, TombstonesUnavailable>;
}

export const TombstoneStore = Context.Service<TombstoneStore>(
  'wallpaperdb.gateway.tombstones.TombstoneStore'
);

export interface TombstoneRetention {
  /** Removes expired tombstones and records of ended Assets, and returns how many. Replicas may
   * sweep concurrently. */
  sweep(): Effect.Effect<number, TombstonesUnavailable>;
}

export const TombstoneRetention = Context.Service<TombstoneRetention>(
  'wallpaperdb.gateway.tombstones.TombstoneRetention'
);
