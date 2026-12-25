import { Context, type Effect, Schema } from 'effect';
import type { ProjectionChange } from '../projection/index.js';

export class BackfillSourceUnavailable extends Schema.TaggedError<BackfillSourceUnavailable>()(
  'BackfillSourceUnavailable',
  { cause: Schema.Defect() }
) {}

export interface BackfillPage {
  /** Current facts, each about another subject. */
  readonly changes: readonly ProjectionChange[];
  /** Continues after this page; absent on the last page. */
  readonly next?: string;
}

/** The current facts of one owning service. Deleted subjects are left out or returned as
 * ended: the live projection learns about deletions from events. */
export interface BackfillSource {
  readonly name: string;
  read(cursor: string | undefined): Effect.Effect<BackfillPage, BackfillSourceUnavailable>;
}

export type BackfillSources = readonly BackfillSource[];
export const BackfillSources = Context.Service<BackfillSources>(
  'wallpaperdb.gateway.backfill.BackfillSources'
);

export class BackfillStoreUnavailable extends Schema.TaggedError<BackfillStoreUnavailable>()(
  'BackfillStoreUnavailable',
  { cause: Schema.Defect() }
) {}

export type BackfillFailure =
  | 'source-unavailable'
  | 'catalogue-unavailable'
  | 'rejected-fact'
  | 'internal-error';

export interface BackfillProgress {
  readonly pages: number;
  readonly facts: number;
}

export interface BackfillRun extends BackfillProgress {
  readonly state: 'running' | 'completed' | 'failed';
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly failure?: BackfillFailure;
}

export interface BackfillRecord {
  /** The most recent run. */
  readonly run?: BackfillRun;
  /** When a run last completed. A later run doesn't clear it. */
  readonly completedAt?: string;
}

/** Remembers runs for as long as the catalogue they fill. Replicas share it, and each operation is
 * atomic. */
export interface BackfillStore {
  /** The sources without which this catalogue is incomplete, fixed when it was created. */
  readonly required: readonly string[];
  /** Whether the live projection had caught up with this catalogue when the store was opened. A
   * catalogue that was filled before this was remembered counts as caught up. */
  readonly caughtUp: boolean;
  records(
    sources: readonly string[]
  ): Effect.Effect<ReadonlyMap<string, BackfillRecord>, BackfillStoreUnavailable>;
  /** Starts a run unless another run reported after `abandonedBefore`. Returns whether it did. */
  claim(
    source: string,
    run: { readonly id: string; readonly now: string; readonly abandonedBefore: string }
  ): Effect.Effect<boolean, BackfillStoreUnavailable>;
  /** Returns false, and changes nothing, once another run replaced this one. */
  report(
    source: string,
    run: { readonly id: string; readonly now: string } & BackfillProgress,
    result?: { readonly failure?: BackfillFailure }
  ): Effect.Effect<boolean, BackfillStoreUnavailable>;
  markCaughtUp(now: string): Effect.Effect<void, BackfillStoreUnavailable>;
}

export const BackfillStore = Context.Service<BackfillStore>(
  'wallpaperdb.gateway.backfill.BackfillStore'
);

export class LiveProjectionUnavailable extends Schema.TaggedError<LiveProjectionUnavailable>()(
  'LiveProjectionUnavailable',
  { cause: Schema.Defect() }
) {}

/** The live projection receives every event from before the first backfill page is read. */
export interface LiveProjection {
  /** Completes once every event published before the call was handled. */
  catchUp(): Effect.Effect<void, LiveProjectionUnavailable>;
}

export const LiveProjection = Context.Service<LiveProjection>(
  'wallpaperdb.gateway.backfill.LiveProjection'
);

export type CatalogueState = 'complete' | 'backfilling' | 'catching-up';

export interface BackfillStatus extends BackfillRecord {
  readonly source: string;
  readonly required: boolean;
}

export type BackfillStart =
  | { readonly _tag: 'Started' }
  | { readonly _tag: 'AlreadyRunning' }
  | { readonly _tag: 'UnknownSource' };

/** Someone allowed to run backfills and see their state. */
export interface BackfillOperator {
  readonly operator: string;
}

export interface Backfills {
  /** Whether visitors can see a complete catalogue. Once complete, it stays complete. */
  catalogue(): Effect.Effect<CatalogueState>;
  /** Runs one source from its first page. The run continues after this returns. */
  start(
    operator: BackfillOperator,
    source: string
  ): Effect.Effect<BackfillStart, BackfillStoreUnavailable>;
  status(
    operator: BackfillOperator
  ): Effect.Effect<readonly BackfillStatus[], BackfillStoreUnavailable>;
  /** Moves an incomplete catalogue one step closer to complete. */
  advance(): Effect.Effect<void, BackfillStoreUnavailable | LiveProjectionUnavailable>;
}

export const Backfills = Context.Service<Backfills>('wallpaperdb.gateway.backfill.Backfills');
