import { DateTime, Effect, Layer } from 'effect';
import { describe } from 'vitest';
import type { Wallpaper } from '../src/capabilities/catalogue/index.js';
import {
  ProjectCatalogue,
  type ProjectionChange,
  ProjectionStore,
  type ProjectionWrite,
  projectionLayer,
} from '../src/capabilities/projection/index.js';
import {
  TombstoneRetention,
  TombstoneStore,
  tombstoneRetentionLayer,
} from '../src/capabilities/tombstones/index.js';
import { capabilityTests } from './helpers/tags.js';
import { wallpaperTombstoneContract } from './helpers/wallpaper-tombstone-contract.js';

type Tombstone = { readonly storedAt: string };

class ControlledStore implements ProjectionStore, TombstoneStore {
  private readonly documents = new Map<string, Wallpaper | Tombstone>();
  private readonly colors = new Set<string>();
  private readonly endedAssets = new Set<string>();
  apply = Effect.fn('test.wallpapers.apply')(function* (
    this: ControlledStore,
    change: ProjectionChange
  ): Effect.fn.Return<ProjectionWrite> {
    if (change._tag === 'AssetCapabilitiesAnnounced') return { _tag: 'Applied' };
    if (change._tag === 'AssetColorsMeasured') {
      if (this.endedAssets.has(change.assetId)) return { _tag: 'Unchanged' };
      const key = `${change.assetId}:${change.sourceId}`;
      if (this.colors.has(key)) return { _tag: 'Unchanged' };
      this.colors.add(key);
      return { _tag: 'Applied' };
    }
    if (!('wallpaperId' in change)) return { _tag: 'Rejected' };
    const id = change.wallpaperId;
    const current = this.documents.get(id);
    if (current !== undefined && 'storedAt' in current) return { _tag: 'Unchanged' };
    if (change._tag === 'WallpaperDeleted') {
      this.endedAssets.add(change.assetId);
      this.documents.set(id, { storedAt: DateTime.formatIso(yield* DateTime.now) });
    }
    if (change._tag === 'WallpaperPublished')
      this.documents.set(id, {
        wallpaperId: id,
        profileId: change.profileId,
        asset: { id: change.assetId, capabilities: [] },
        uploadedAt: change.occurrence.occurredAt,
        updatedAt: change.occurrence.occurredAt,
      });
    return { _tag: 'Applied' };
  });
  removeStoredUntil(instant: string) {
    return Effect.sync(() => {
      const expired = [...this.documents].filter(
        ([, document]) => 'storedAt' in document && document.storedAt <= instant
      );
      for (const [id] of expired) this.documents.delete(id);
      return expired.length;
    });
  }
  removeEndedAssetsUntil = () => Effect.succeed(0);
  read(id: string): Effect.Effect<Wallpaper | null> {
    return Effect.sync(() => {
      const document = this.documents.get(id);
      return document === undefined || 'storedAt' in document ? null : document;
    });
  }
}

describe('Wallpaper tombstones', capabilityTests, () => {
  wallpaperTombstoneContract(
    Effect.gen(function* () {
      const store = new ControlledStore();
      const services = yield* Layer.build(
        Layer.merge(projectionLayer, tombstoneRetentionLayer).pipe(
          Layer.provide(
            Layer.merge(Layer.succeed(ProjectionStore, store), Layer.succeed(TombstoneStore, store))
          )
        )
      );
      return {
        ...(yield* Effect.all({ project: ProjectCatalogue, retention: TombstoneRetention }).pipe(
          Effect.provide(services)
        )),
        read: (id: string) => store.read(id),
      };
    })
  );
});
