import { Context, type Effect } from 'effect';
import type { CommandContext } from '../../lifecycle/index.js';
import type { SourceFailure } from './failure.js';

export interface SourceConfirmation {
  readonly context: CommandContext;
  readonly id: string;
  readonly applicationId: string;
  readonly assetId: string;
  readonly assetType: string;
  readonly candidateId: string;
  readonly sourceId: string;
  readonly defaultSourceId: string;
  readonly sourceSetRevision: string;
  readonly deliveryRevision: string;
  readonly initialAnalysisSourceId: string;
}

export interface SourcePublication {
  readonly confirmation: SourceConfirmation;
  readonly id: string;
  readonly leaseId: string;
  readonly occurredAt: string;
  readonly attempts: number;
}

/** Retries share one quarantine occurrence. Deliberate recovery starts another. */
export interface SourceConfirmationAlert extends SourceConfirmation {
  readonly quarantineId: string;
}

export interface SourceAcceptanceOutboxPort {
  readonly claim: (limit: number) => Effect.Effect<readonly SourcePublication[], SourceFailure>;
  readonly published: (publication: SourcePublication) => Effect.Effect<void, SourceFailure>;
  readonly failed: (publication: SourcePublication) => Effect.Effect<void, SourceFailure>;
  readonly pendingAlerts: () => Effect.Effect<readonly SourceConfirmationAlert[], SourceFailure>;
  readonly alerted: (alert: SourceConfirmationAlert) => Effect.Effect<void, SourceFailure>;
  readonly recover: (id: string) => Effect.Effect<boolean, SourceFailure>;
}

export class SourceAcceptanceOutbox extends Context.Service<
  SourceAcceptanceOutbox,
  SourceAcceptanceOutboxPort
>()('wallpaperdb.asset.sources.SourceAcceptanceOutbox') {}
