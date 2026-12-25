import { DateTime, Effect, Schema } from 'effect';
import type { ProjectionChange } from '../../capabilities/projection/index.js';
import { getDocument, type SearchStorage, writeConditionally } from './conditional-write.js';
import { assetSnapshot, supersedes, timestamp } from './documents.js';

type AssetChange = Extract<
  ProjectionChange,
  { _tag: 'WallpaperPublished' | 'AssetCapabilitiesAnnounced' }
>;

export const assetCapabilitiesIndexMapping = {
  properties: {
    assetId: { type: 'keyword' },
    wallpaperId: { type: 'keyword' },
    terminal: { type: 'boolean' },
    revision: { type: 'long' },
    deletedAt: { type: 'date' },
    snapshot: { type: 'object', enabled: false },
  },
};

/** One Wallpaper reference and the Asset's newest snapshot meet here, whichever arrives first. */
const liveAsset = Schema.Struct({
  assetId: Schema.NonEmptyString,
  wallpaperId: Schema.optionalKey(Schema.NonEmptyString),
  terminal: Schema.Literal(false),
  snapshot: Schema.optionalKey(assetSnapshot),
});
/** Outlasts the Wallpaper document, so replayed events never restore an ended Asset's Wallpaper. */
const endedAsset = Schema.Struct({
  assetId: Schema.NonEmptyString,
  wallpaperId: Schema.optionalKey(Schema.NonEmptyString),
  terminal: Schema.Literal(true),
  revision: Schema.NonEmptyString,
  deletedAt: timestamp,
});
const assetRecord = Schema.Union([liveAsset, endedAsset]);
type AssetRecord = typeof assetRecord.Type;

const decode = Schema.decodeUnknownEffect(
  Schema.Struct({
    _index: Schema.NonEmptyString,
    _id: Schema.NonEmptyString,
    _seq_no: Schema.Int,
    _primary_term: Schema.Int,
    _source: assetRecord,
  })
);

function next(current: AssetRecord, change: AssetChange, now: string): AssetRecord | null {
  if (current.terminal) return null;
  if (change._tag === 'WallpaperPublished')
    return current.wallpaperId === undefined
      ? { ...current, wallpaperId: change.wallpaperId }
      : null;
  const { snapshot } = change;
  if (!supersedes(snapshot, current.snapshot)) return null;
  if (!snapshot.terminal) return { ...current, snapshot };
  const { snapshot: _removed, ...identity } = current;
  return { ...identity, terminal: true, revision: snapshot.revision, deletedAt: now };
}

/** Keeps this half and returns both. Replays return them again, so an interrupted join completes. */
export const joinAsset = Effect.fn('catalogue.storage.join-asset')(function* (
  storage: SearchStorage,
  index: string,
  change: AssetChange
) {
  const assetId = change._tag === 'WallpaperPublished' ? change.assetId : change.snapshot.assetId;
  const now = DateTime.formatIso(yield* DateTime.now);
  const { written, document } = yield* writeConditionally(storage, {
    index,
    id: assetId,
    decode,
    identifies: (stored) => stored.assetId === assetId,
    next: (current) => next(current ?? { assetId, terminal: false }, change, now),
  });
  return { written, asset: document ?? { assetId, terminal: false } };
});

export const assetEnded = Effect.fnUntraced(function* (
  storage: SearchStorage,
  index: string,
  assetId: string
) {
  const stored = yield* getDocument(storage, index, assetId);
  return stored !== null && (yield* decode(stored))._source.terminal;
});
