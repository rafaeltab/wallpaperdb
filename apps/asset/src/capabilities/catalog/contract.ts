import { Context, type Effect, Schema } from 'effect';

export class CatalogFailure extends Schema.TaggedError<CatalogFailure>()('CatalogFailure', {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {}

export interface Occurrence {
  readonly source: string;
  readonly id: string;
}

export interface ProjectionMetadata {
  readonly occurrence: Occurrence;
  readonly occurredAt: string;
  readonly correlationId?: string;
  readonly causationId?: string;
  readonly causationSource?: string;
  readonly traceparent?: string;
  readonly tracestate?: string;
}

export type AssetLocation =
  | {
      readonly reference: {
        readonly owner: 'user';
        readonly id: string;
      };
    }
  | { readonly storageBucket: string; readonly storageKey: string };

interface AssetMetadata {
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;
  readonly fileSizeBytes: number;
  readonly createdAt: string;
}

export type Asset = AssetMetadata & AssetLocation & { readonly id: string };

export type ProjectionInput = ProjectionMetadata & {
  readonly kind: 'profile';
  readonly profile: {
    readonly id: string;
    readonly version: number;
    readonly pictureId: string | null;
    readonly updatedAt: string;
  };
  readonly asset?: Asset;
};

/** Atomically accepts an occurrence and projects its facts. Replays are no-ops; profile heads only advance. */
export interface CatalogProjectionPort {
  readonly accept: (input: ProjectionInput) => Effect.Effect<void, CatalogFailure>;
}

export class CatalogProjection extends Context.Service<CatalogProjection, CatalogProjectionPort>()(
  'wallpaperdb.asset.catalog.CatalogProjection'
) {}

export interface CatalogHealthPort {
  readonly check: Effect.Effect<boolean>;
}

export class CatalogHealth extends Context.Service<CatalogHealth, CatalogHealthPort>()(
  'wallpaperdb.asset.catalog.CatalogHealth'
) {}
