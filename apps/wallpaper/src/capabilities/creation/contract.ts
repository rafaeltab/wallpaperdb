import { Context, Data, type Effect } from 'effect';
export interface WorkflowTrace {
  readonly traceparent?: string;
  readonly tracestate?: string;
}
export interface Creator {
  readonly namespace: string;
  readonly subject: string;
}
export class CreatorAuthentication extends Context.Service<
  CreatorAuthentication,
  {
    readonly verify: (
      authorization: string | undefined
    ) => Effect.Effect<Creator | null, WorkflowFailure>;
  }
>()('wallpaperdb.wallpaper.creation.CreatorAuthentication') {}
export interface SourceIntent {
  readonly candidateId: string;
  readonly intentId: string;
}
export interface LiveWallpaper {
  attentionRequired?: boolean;
  readonly id: string;
  readonly owner: Creator;
  readonly key: string;
  readonly commandId: string;
  readonly creationEventId: string;
  readonly createdAt: string;
  state: 'creating-asset' | 'awaiting-source' | 'accepting-source' | 'published' | 'failed';
  assetId: string | null;
  intent: SourceIntent | null;
  sourceId: string | null;
  initialAnalysisSourceId: string | null;
  /** 0 until the Wallpaper is published. */
  version: number;
  /** Set once the Wallpaper is published. */
  publishedAt?: string;
}
/** What stays of a deleted Wallpaper, permanently. Nothing here identifies the contributor or
 * derives from their request. The creation identities match an Asset confirmed after the
 * deletion, so that it's deleted too. */
export interface DeletedWallpaper {
  attentionRequired?: boolean;
  readonly id: string;
  readonly commandId: string;
  readonly creationEventId: string;
  readonly deletionCommandId: string;
  readonly deletedAt: string;
  readonly state: 'deleted';
  assetId: string | null;
  readonly version: number;
}
export type Wallpaper = LiveWallpaper | DeletedWallpaper;
export interface AssetDeletion {
  readonly commandId: string;
  readonly wallpaperId: string;
  readonly assetId: string;
}
/** What the Catalogue shows of a Wallpaper, as its publication announced it at this version. */
export interface PublishedWallpaper {
  readonly wallpaperId: string;
  readonly contributorId: string;
  readonly assetId: string;
  readonly firstSourceId: string;
  readonly initialAnalysisSourceId: string;
  readonly version: number;
  readonly publishedAt: string;
}
export interface Publication extends PublishedWallpaper {
  readonly id: string;
  readonly causationId: string;
  readonly trace?: WorkflowTrace;
}
export class WorkflowFailure extends Data.TaggedError('WorkflowFailure')<{
  readonly operation: string;
  readonly cause: unknown;
}> {}
export type WallpaperOutcome =
  | { readonly kind: 'wallpaper'; readonly wallpaper: LiveWallpaper }
  | { readonly kind: 'unavailable' | 'conflict' | 'forbidden' | 'contributor-erased' };
export interface AssetResult {
  readonly wallpaperId: string;
  readonly commandId: string;
  /** The event that carried the command. For an answer to a deletion it's the deletion's. */
  readonly creationEventId: string;
  readonly outcome: 'created' | 'rejected' | 'deleted' | 'already-deleted';
  readonly assetId: string | null;
}
export interface SourceAcceptance extends SourceIntent {
  readonly assetId: string;
  readonly sourceId: string;
  readonly defaultSourceId: string;
  readonly initialAnalysisSourceId: string;
  readonly occurrenceId: string;
  readonly trace?: WorkflowTrace;
}
export interface CreationPosition {
  readonly createdAt: string;
  readonly id: string;
}
/** `after` is the ID of the last Wallpaper already read. */
export interface PublishedPage {
  readonly after: string | undefined;
  readonly limit: number;
}
export interface CreationPort {
  /** Every contributor's published Wallpapers, in a stable ID order. */
  readonly listPublished: (
    page: PublishedPage
  ) => Effect.Effect<readonly PublishedWallpaper[], WorkflowFailure>;
  readonly list: (
    owner: Creator,
    before?: CreationPosition
  ) => Effect.Effect<readonly LiveWallpaper[], WorkflowFailure>;
  readonly begin: (
    owner: Creator,
    key: string,
    trace?: WorkflowTrace
  ) => Effect.Effect<WallpaperOutcome, WorkflowFailure>;
  readonly get: (owner: Creator, id: string) => Effect.Effect<WallpaperOutcome, WorkflowFailure>;
  readonly expectSource: (
    owner: Creator,
    id: string,
    intent: SourceIntent
  ) => Effect.Effect<WallpaperOutcome, WorkflowFailure>;
  /** requires-attention: Asset refused to delete the Asset of a deleted Wallpaper. */
  readonly assetResult: (
    result: AssetResult
  ) => Effect.Effect<'applied' | 'ignored' | 'requires-attention', WorkflowFailure>;
  readonly sourceAccepted: (
    confirmation: SourceAcceptance
  ) => Effect.Effect<'applied' | 'ignored', WorkflowFailure>;
}
export class Creation extends Context.Service<Creation, CreationPort>()(
  'wallpaperdb.wallpaper.creation.Creation'
) {}
export interface WorkflowStorePort {
  /** Published Wallpapers in a stable ID order, without deleted ones. Each one and its version
   * come from one consistent state. */
  readonly listPublished: (
    page: PublishedPage
  ) => Effect.Effect<readonly PublishedWallpaper[], WorkflowFailure>;
  readonly list: (
    owner: Creator,
    before?: CreationPosition
  ) => Effect.Effect<readonly LiveWallpaper[], WorkflowFailure>;
  /** Refuses an erased contributor. The check and the creation are serialized with the erasure's
   * fence, so the erasure sees every creation that got through. */
  readonly begin: (
    owner: Creator,
    key: string,
    trace?: WorkflowTrace
  ) => Effect.Effect<LiveWallpaper | 'contributor-erased', WorkflowFailure>;
  /** transition must be pure; it receives detached values. */
  readonly change: <A>(
    selector:
      | { readonly kind: 'wallpaper'; readonly id: string }
      | { readonly kind: 'asset'; readonly id: string; readonly sourceIntent?: SourceIntent },
    transition: (
      wallpaper: Wallpaper | null,
      registered: boolean
    ) => {
      readonly wallpaper: Wallpaper | null;
      readonly result: A;
      readonly publication?: Publication;
      readonly registration?: SourceIntent;
      readonly assetDeletion?: AssetDeletion;
    }
  ) => Effect.Effect<A, WorkflowFailure>;
}
export class WorkflowStore extends Context.Service<WorkflowStore, WorkflowStorePort>()(
  'wallpaperdb.wallpaper.creation.WorkflowStore'
) {}

export interface WorkflowPublication {
  readonly id: string;
  readonly wallpaperId: string;
  readonly destination: string;
  readonly event: Readonly<Record<string, unknown>>;
  readonly leaseId: string;
  /** Earlier claimed attempts; the current claim has already consumed its durable attempt. */
  readonly attempts: number;
}
export type WorkflowAlert =
  | {
      readonly id: string;
      readonly scope: 'outbox';
      readonly reason: 'exhausted';
      readonly quarantineId: string;
    }
  | {
      readonly id: string;
      readonly scope: 'confirmation' | 'erasure';
      readonly reason: 'invalid' | 'exhausted';
    };
/** Leased claims survive restart and consume the finite budget even when abandoned.
 * Publication is complete only after broker PubAck.
 * Exhausted attempts remain quarantined with their original identity, never reset
 * by an HTTP retry. Deliberate recovery renews the durable quarantine identity;
 * notification retries retain it. Acknowledgement only closes the matching active
 * quarantine. Recovery is available only to trusted operator composition. */
export interface WorkflowDeliveryPort {
  readonly alerts: () => Effect.Effect<readonly WorkflowAlert[], WorkflowFailure>;
  readonly alerted: (alert: WorkflowAlert) => Effect.Effect<void, WorkflowFailure>;
  readonly retainedConfirmation: (id: string) => Effect.Effect<string | null, WorkflowFailure>;
  readonly confirmationRecovered: (id: string) => Effect.Effect<void, WorkflowFailure>;
  readonly claim: () => Effect.Effect<readonly WorkflowPublication[], WorkflowFailure>;
  readonly complete: (publication: WorkflowPublication) => Effect.Effect<void, WorkflowFailure>;
  readonly failed: (publication: WorkflowPublication) => Effect.Effect<void, WorkflowFailure>;
  readonly quarantine: (
    id: string,
    payload: string,
    reason: string,
    target?: { readonly kind: 'wallpaper' | 'asset'; readonly id: string }
  ) => Effect.Effect<void, WorkflowFailure>;
  readonly recover: (id: string) => Effect.Effect<boolean, WorkflowFailure>;
}
export class WorkflowDelivery extends Context.Service<WorkflowDelivery, WorkflowDeliveryPort>()(
  'wallpaperdb.wallpaper.creation.WorkflowDelivery'
) {}

export class WorkflowHealth extends Context.Service<
  WorkflowHealth,
  { readonly check: () => Effect.Effect<boolean> }
>()('wallpaperdb.wallpaper.creation.WorkflowHealth') {}
