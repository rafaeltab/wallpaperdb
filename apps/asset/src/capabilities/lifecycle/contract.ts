import { Context, Data, type Effect } from 'effect';

export interface Owner {
  readonly namespace: string;
  readonly subject: string;
}
export interface Correlation {
  readonly commandId: string;
  readonly applicationReference: string;
}
export type Command = Correlation &
  (
    | {
        readonly operation: 'create';
        readonly assetType: string;
        readonly ownerSubject: string;
        /** When the application first issued the command, unchanged by redelivery or recovery. */
        readonly issuedAt: Date;
      }
    | { readonly operation: 'erase-owner'; readonly ownerSubject: string }
    | { readonly operation: 'delete'; readonly assetId: string }
    | {
        readonly operation: 'create' | 'delete' | 'erase-owner';
        readonly invalid: true;
        readonly payloadIdentity: string;
      }
  );
export type Rejection =
  | 'malformed-command'
  | 'idempotency-conflict'
  | 'forbidden-operation'
  | 'unsupported-type'
  | 'unavailable-asset'
  | 'expired-command'
  | 'owner-erased';
export type CommandResult = Correlation &
  (
    | { readonly outcome: 'created' | 'deleted' | 'already-deleted'; readonly assetId: string }
    | { readonly outcome: 'rejected'; readonly assetId: string | null; readonly reason: Rejection }
    | { readonly outcome: 'owner-erased'; readonly assetId: null; readonly deletedAssets: number }
  );
export interface OwnedAsset {
  readonly id: string;
  readonly applicationId: string;
  readonly assetType: string;
  readonly owner: Owner;
}
export interface OwnedAssetRecord {
  readonly id: string;
  readonly applicationId: string;
  readonly assetType: string;
  readonly createdAt: string;
  /** Creation order, stable across pages. */
  readonly position: number;
}
export interface OwnedAssetPage {
  readonly assets: readonly Omit<OwnedAssetRecord, 'position'>[];
  /** Continues after the last returned Asset; null once every live Asset was returned. */
  readonly next: number | null;
}
export class LifecycleFailure extends Data.TaggedError('LifecycleFailure')<{
  readonly operation: string;
  readonly cause: unknown;
}> {}
export interface Acceptance {
  readonly context: CommandContext;
  readonly revision: string;
  readonly applicationId: string;
  /** The command without its owner, which would otherwise outlive the Asset or the erasure. */
  readonly canonical: string;
  /** Compared on replay only while the store still holds the recorded owner. */
  readonly ownerSubject?: string;
  readonly correlation: Correlation;
  readonly decision:
    | { readonly kind: 'create'; readonly assetType: string; readonly owner: Owner }
    | {
        readonly kind: 'delete';
        readonly assetId: string;
        readonly evidenceRetentionMsByType: Readonly<Record<string, number>>;
      }
    | { readonly kind: 'erase-owner'; readonly owner: Owner; readonly fencedUntil: Date }
    | { readonly kind: 'reject'; readonly reason: Rejection };
}
/** Atomically records (application, command), assigns a non-reused Asset identity,
 * and records the result outbox. Canonical payload includes operation. Equal
 * replay returns the original result, conflicting reuse records a safe rejection.
 * Every write fences the active revision in the same transaction. No external I/O
 * participates in that transaction. Deletion locks the same Asset row as Source
 * changes, checks its Creating application, and commits terminal state, empty
 * capability responsibility, fixed evidence deadlines and cleanup obligations.
 * Deletion also erases the owner from the Asset and its creation command; only
 * unreclaimed cleanup keeps it. Terminal fences are permanent. Command fences last
 * until cleanup expires them. A lost COMMIT response is resolved by replay.
 *
 * Erasing an Owner fences it, deletes all its live Assets from every application and
 * makes the bytes it still retains due at once, including those of Assets deleted
 * earlier. Until the fence ends, creation for that Owner is rejected and its subject
 * is not recorded. An erasure is serialized with every creation for the same Owner.
 * Only the fence knows which Owner a command erased, and it names just the latest
 * command, so reuse of an older one for another Owner repeats its first result. */
export interface LifecycleStorePort {
  readonly accept: (input: Acceptance) => Effect.Effect<CommandResult, LifecycleFailure>;
  readonly find: (assetId: string) => Effect.Effect<OwnedAsset | null, LifecycleFailure>;
  /** Live Assets of exactly this Owner in creation order, strictly after a position. */
  readonly owned: (
    owner: Owner,
    after: number,
    limit: number
  ) => Effect.Effect<readonly OwnedAssetRecord[], LifecycleFailure>;
}
export class LifecycleStore extends Context.Service<LifecycleStore, LifecycleStorePort>()(
  'wallpaperdb.asset.lifecycle.LifecycleStore'
) {}
export interface ResultPublication {
  readonly context: CommandContext;
  readonly id: string;
  readonly leaseId: string;
  readonly applicationId: string;
  readonly result: CommandResult;
  readonly occurredAt: string;
  readonly attempts: number;
}
/** Notification identity is independent of the business result. It is durable
 * through retries/restart and renewed atomically only by accepted recovery. */
export interface ResultAlert {
  readonly id: string;
  readonly notificationOccurrence: string;
  readonly applicationId: string;
  readonly context: CommandContext;
}
/** Claims are leased across replicas. Results retain stable occurrence identity
 * through ambiguous publication and restart. Failure increments a durable finite
 * attempt counter; exhausted work remains inspectable until operator recovery.
 * Acknowledgements match both the duty and its current unresolved quarantine occurrence. */
export interface ResultOutboxPort {
  readonly pendingAlerts: (
    limit: number
  ) => Effect.Effect<readonly ResultAlert[], LifecycleFailure>;
  readonly alerted: (alert: ResultAlert) => Effect.Effect<void, LifecycleFailure>;
  /** Only trusted operator composition exposes deliberate recovery. Replaying a command does not reset exhausted publication attempts. */
  readonly recover: (id: string) => Effect.Effect<boolean, LifecycleFailure>;
  readonly claim: (limit: number) => Effect.Effect<readonly ResultPublication[], LifecycleFailure>;
  readonly published: (publication: ResultPublication) => Effect.Effect<void, LifecycleFailure>;
  readonly failed: (publication: ResultPublication) => Effect.Effect<void, LifecycleFailure>;
}
export class ResultOutbox extends Context.Service<ResultOutbox, ResultOutboxPort>()(
  'wallpaperdb.asset.lifecycle.ResultOutbox'
) {}
export interface LifecyclePolicy {
  readonly assetTypes: Readonly<
    Record<string, { readonly retention: { readonly evidenceMs: number } }>
  >;
  readonly revision: string;
  readonly applications: Readonly<
    Record<
      string,
      {
        readonly ownerNamespace: string;
        readonly allowedOperations: readonly string[];
        readonly allowedTypes: readonly string[];
      }
    >
  >;
}
export interface AssetInspection {
  readonly assetId: string;
  readonly assetType: string;
  readonly sources: readonly { readonly sourceId: string }[];
  readonly defaultSourceId: string | null;
  readonly sourceSetRevision: string;
  readonly deliveryRevision?: string;
}
export interface LifecyclePort {
  readonly command: (
    applicationId: string,
    command: Command,
    context: CommandContext
  ) => Effect.Effect<CommandResult, LifecycleFailure>;
  readonly inspect: (
    owner: Owner,
    assetId: string
  ) => Effect.Effect<
    { readonly kind: 'found'; readonly asset: AssetInspection } | { readonly kind: 'unavailable' },
    LifecycleFailure
  >;
  /** Lists what one Owner has across every Creating application. The calling application's
   * Owner namespace applies; an application without one fails instead of finding nothing. */
  readonly owned: (
    applicationId: string,
    ownerSubject: string,
    after?: number
  ) => Effect.Effect<OwnedAssetPage, LifecycleFailure>;
}
export interface CommandContext {
  readonly occurrence: { readonly source: string; readonly id: string };
  readonly correlationId?: string;
  readonly traceparent?: string;
  readonly tracestate?: string;
}
export class Lifecycle extends Context.Service<Lifecycle, LifecyclePort>()(
  'wallpaperdb.asset.lifecycle.Lifecycle'
) {}
