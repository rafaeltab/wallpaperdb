import { DateTime, Effect, Layer, Logger } from 'effect';
import type { MsgHdrs } from 'nats';
import { deliverProjection } from '../../../src/adapters/events/index.js';

export type EventDeliveryOutcome = Effect.Success<ReturnType<typeof deliverProjection>>;
import type { Wallpaper } from '../../../src/capabilities/catalogue/index.js';
import {
  ProjectCatalogue,
  type ProjectionChange,
  type ProjectionOutcome,
  ProjectionStore,
  ProjectionUnavailable,
  type ProjectionWrite,
  projectionLayer,
} from '../../../src/capabilities/projection/index.js';
import {
  TombstoneRetention,
  TombstoneStore,
  tombstoneRetentionLayer,
} from '../../../src/capabilities/tombstones/index.js';
import { ControlledProfiles } from '../../helpers/controlled-profiles.js';

export type ProjectionResult =
  | { readonly _tag: 'Ok'; readonly outcome: ProjectionOutcome }
  | { readonly _tag: 'Unavailable'; readonly error: ProjectionUnavailable };

class ControlledProjectionStore implements ProjectionStore {
  readonly changes: ProjectionChange[] = [];

  constructor(
    private readonly result: ProjectionWrite | ProjectionUnavailable = { _tag: 'Applied' }
  ) {}

  apply = Effect.fn('test.projection.apply')(function* (
    this: ControlledProjectionStore,
    change: ProjectionChange
  ) {
    if (this.result._tag === 'ProjectionUnavailable') return yield* this.result;
    this.changes.push(change);
    return this.result;
  });
}

export class InProcessProjectionProtocol {
  private readonly store: ControlledProjectionStore;
  private readonly layer: Layer.Layer<ProjectCatalogue>;

  constructor(result: ProjectionWrite | ProjectionUnavailable = { _tag: 'Applied' }) {
    this.store = new ControlledProjectionStore(result);
    this.layer = projectionLayer.pipe(Layer.provide(Layer.succeed(ProjectionStore, this.store)));
  }

  get recordedChanges(): readonly ProjectionChange[] {
    return this.store.changes;
  }

  record(change: ProjectionChange): Promise<ProjectionResult> {
    return Effect.runPromise(
      ProjectCatalogue.use((projection) => projection.record(change)).pipe(
        Effect.provide(this.layer),
        Effect.map((outcome): ProjectionResult => ({ _tag: 'Ok', outcome })),
        Effect.catchTag('ProjectionUnavailable', (error) =>
          Effect.succeed<ProjectionResult>({ _tag: 'Unavailable', error })
        )
      )
    );
  }
}

export class EventDeliveryProtocol {
  readonly changes: ProjectionChange[] = [];
  readonly logs: string[] = [];

  constructor(
    private readonly outcome: ProjectionOutcome | ProjectionUnavailable = { _tag: 'Completed' },
    private readonly captureLogs = false
  ) {}

  deliverJson(
    subject: string,
    payload: unknown,
    options: { attempt?: number; headers?: MsgHdrs } = {}
  ): Promise<EventDeliveryOutcome> {
    return this.deliverBytes(subject, new TextEncoder().encode(JSON.stringify(payload)), options);
  }

  deliverText(
    subject: string,
    text: string,
    options: { attempt?: number; headers?: MsgHdrs } = {}
  ): Promise<EventDeliveryOutcome> {
    return this.deliverBytes(subject, new TextEncoder().encode(text), options);
  }

  deliverBytes(
    subject: string,
    payload: Uint8Array,
    options: { attempt?: number; headers?: MsgHdrs } = {}
  ): Promise<EventDeliveryOutcome> {
    const project: ProjectCatalogue = {
      record: (change) =>
        Effect.suspend(() => {
          this.changes.push(change);
          return this.outcome instanceof ProjectionUnavailable
            ? Effect.fail(this.outcome)
            : Effect.succeed(this.outcome);
        }),
    };
    let effect: Effect.Effect<EventDeliveryOutcome> = deliverProjection({
      subject,
      payload,
      attempt: options.attempt ?? 1,
      headers: options.headers,
    }).pipe(Effect.provideService(ProjectCatalogue, project));

    if (this.captureLogs) {
      effect = effect.pipe(
        Effect.provide(
          Logger.layer([Logger.map(Logger.formatJson, (line) => void this.logs.push(line))])
        )
      );
    }

    return Effect.runPromise(effect);
  }
}

type WallpaperTombstone = { readonly storedAt: string };

class ControlledWallpaperStore implements ProjectionStore, TombstoneStore {
  private readonly documents = new Map<string, Wallpaper | WallpaperTombstone>();
  private readonly colors = new Set<string>();
  private readonly endedAssets = new Set<string>();

  apply = Effect.fn('test.wallpapers.apply')(function* (
    this: ControlledWallpaperStore,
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
    if (change._tag === 'WallpaperPublished') {
      this.documents.set(id, {
        wallpaperId: id,
        profileId: change.profileId,
        asset: { id: change.assetId, capabilities: [] },
        uploadedAt: change.occurrence.occurredAt,
        updatedAt: change.occurrence.occurredAt,
      });
    }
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

export function acquireControlledProfileTombstones() {
  return Effect.gen(function* () {
    const store = new ControlledProfiles();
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
  });
}

export function acquireControlledWallpaperTombstones() {
  return Effect.gen(function* () {
    const store = new ControlledWallpaperStore();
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
  });
}
