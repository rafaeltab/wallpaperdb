import { DateTime, Effect } from 'effect';
import type { Profile } from '../../../src/capabilities/catalogue/index.js';
import type {
  ProjectionChange,
  ProjectionStore,
  ProjectionWrite,
} from '../../../src/capabilities/projection/index.js';
import type { TombstoneStore } from '../../../src/capabilities/tombstones/index.js';

type Tombstone = { readonly version: number; readonly storedAt: string };

export class ControlledProfiles implements ProjectionStore, TombstoneStore {
  private readonly documents = new Map<string, Profile | Tombstone>();
  apply = Effect.fn('test.profiles.apply')(function* (
    this: ControlledProfiles,
    change: ProjectionChange
  ): Effect.fn.Return<ProjectionWrite> {
    if (change._tag !== 'ProfilePublished' && change._tag !== 'ProfileDeleted')
      return { _tag: 'Rejected' };
    const [id, document] =
      change._tag === 'ProfilePublished'
        ? [change.profile.id, change.profile]
        : [
            change.profileId,
            { version: change.version, storedAt: DateTime.formatIso(yield* DateTime.now) },
          ];
    if ((this.documents.get(id)?.version ?? 0) >= document.version) return { _tag: 'Unchanged' };
    this.documents.set(id, document);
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
  read(id: string): Effect.Effect<Profile | null> {
    return Effect.sync(() => {
      const document = this.documents.get(id);
      return document === undefined || 'storedAt' in document ? null : document;
    });
  }
}
