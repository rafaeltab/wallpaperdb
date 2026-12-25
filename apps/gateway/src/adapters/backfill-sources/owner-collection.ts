import type { BackfillEntity } from '@wallpaperdb/backfill';
import type { ProjectionChange } from '../../capabilities/projection/index.js';

export interface OwnerCollection {
  readonly collection: string;
  /** The private origin of the service that owns the collection. */
  readonly origin: string;
  /** Returns undefined for a snapshot that breaks the owner's contract. */
  toChange(entity: BackfillEntity): ProjectionChange | undefined;
}
