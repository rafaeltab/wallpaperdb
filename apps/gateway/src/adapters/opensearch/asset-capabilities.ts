import { DateTime, Effect, Schema } from 'effect';
import type { Profile, ProfilePictureHdr } from '../../capabilities/catalogue/index.js';
import type { AssetSnapshot, ProjectionChange } from '../../capabilities/projection/index.js';
import {
  getDocument,
  SearchProtocolError,
  SearchRequestError,
  type SearchStorage,
  writeConditionally,
} from './conditional-write.js';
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
    announcedAt: { type: 'date' },
    snapshot: { type: 'object', enabled: false },
  },
};

/** One Wallpaper reference and the Asset's newest snapshot meet here, whichever arrives first. */
const liveAsset = Schema.Struct({
  assetId: Schema.NonEmptyString,
  wallpaperId: Schema.optionalKey(Schema.NonEmptyString),
  terminal: Schema.Literal(false),
  snapshot: Schema.optionalKey(assetSnapshot),
  /** When Asset announced the snapshot. Records from before this field existed lack it. */
  announcedAt: Schema.optionalKey(timestamp),
});
/** Outlasts the Wallpaper's tombstone and every older event, so that none restores an ended Asset's
 * Wallpaper or colors. It has no revision when the Wallpaper's deletion came before the terminal
 * snapshot. */
const endedAsset = Schema.Struct({
  assetId: Schema.NonEmptyString,
  wallpaperId: Schema.optionalKey(Schema.NonEmptyString),
  terminal: Schema.Literal(true),
  revision: Schema.optionalKey(Schema.NonEmptyString),
  deletedAt: timestamp,
});
const assetRecord = Schema.Union([liveAsset, endedAsset]);
type AssetRecord = typeof assetRecord.Type;

const storedFields = {
  _index: Schema.NonEmptyString,
  _id: Schema.NonEmptyString,
  _seq_no: Schema.Int,
  _primary_term: Schema.Int,
};
const decode = Schema.decodeUnknownEffect(Schema.Struct({ ...storedFields, _source: assetRecord }));
/** An Asset must also end when this version can no longer read what it could deliver. */
const decodeEndable = Schema.decodeUnknownEffect(
  Schema.Struct({
    ...storedFields,
    _source: Schema.Union([
      endedAsset,
      Schema.Struct({
        assetId: Schema.NonEmptyString,
        wallpaperId: Schema.optionalKey(Schema.NonEmptyString),
      }),
    ]),
  })
);

function next(current: AssetRecord, change: AssetChange, now: string): AssetRecord | null {
  if (current.terminal) return null;
  if (change._tag === 'WallpaperPublished')
    return current.wallpaperId === undefined
      ? { ...current, wallpaperId: change.wallpaperId }
      : null;
  const { snapshot } = change;
  if (!snapshot.terminal)
    return supersedes(snapshot, current.snapshot)
      ? { ...current, snapshot, announcedAt: change.occurrence.occurredAt }
      : null;
  const { snapshot: _snapshot, announcedAt: _announcedAt, ...identity } = current;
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

const batchDecode = Schema.decodeUnknownEffect(
  Schema.Struct({
    docs: Schema.Array(
      Schema.Union([
        Schema.Struct({ found: Schema.Literal(false) }),
        Schema.Struct({ found: Schema.Literal(true), _source: assetRecord }),
      ])
    ),
  })
);

function qualifiedHdrRow(
  row: AssetSnapshot['capabilities'][number],
  motion: ProfilePictureHdr['motion']
): ProfilePictureHdr | undefined {
  if (row.kind !== 'qualified' || row.range !== 'hdr' || row.motion !== motion) return undefined;
  if (row.format === 'gif' || row.gamut === null) return undefined;
  if (!row.coverage.some(({ limitsIndex }) => limitsIndex !== null)) return undefined;
  return { format: row.format, motion, gamut: row.gamut };
}

/** Compact qualified HDR delivery facts for a Profile picture, matching the picture's own motion
 * so an animated picture never advertises a still HDR frame. */
export function profilePictureHdr(
  snapshot: AssetSnapshot | undefined
): ProfilePictureHdr | undefined {
  if (!snapshot || snapshot.terminal) return undefined;
  const motion = snapshot.capabilities.some((row) => row.motion === 'animated')
    ? 'animated'
    : 'static';
  for (const row of snapshot.capabilities) {
    const hdr = qualifiedHdrRow(row, motion);
    if (hdr) return hdr;
  }
  return undefined;
}

export const readPictureHdrs = Effect.fnUntraced(function* (
  storage: SearchStorage,
  index: string,
  assetIds: readonly string[]
) {
  const unique = [...new Set(assetIds.filter((id) => id.startsWith('asset_')))];
  const map = new Map<string, ProfilePictureHdr>();
  if (unique.length === 0) return map;
  if (unique.length === 1) {
    const stored = yield* getDocument(storage, index, unique[0]);
    if (stored === null) return map;
    const record = (yield* decode(stored))._source;
    const hdr = record.terminal ? undefined : profilePictureHdr(record.snapshot);
    if (hdr) map.set(record.assetId, hdr);
    return map;
  }
  const result = yield* storage.request(() =>
    storage.client.mget({ index, body: { ids: unique } })
  );
  const { docs } = yield* batchDecode(result.body);
  if (docs.length !== unique.length)
    return yield* new SearchRequestError({
      cause: new SearchProtocolError({ message: 'Invalid asset capabilities batch response' }),
    });
  for (const doc of docs) {
    if (!doc.found || doc._source.terminal) continue;
    const hdr = profilePictureHdr(doc._source.snapshot);
    if (hdr) map.set(doc._source.assetId, hdr);
  }
  return map;
});

export function withPictureHdr<T extends Pick<Profile, 'pictureAssetId'>>(
  profile: T,
  hdrs: ReadonlyMap<string, ProfilePictureHdr>
): T & { pictureHdr?: ProfilePictureHdr } {
  const hdr = profile.pictureAssetId ? hdrs.get(profile.pictureAssetId) : undefined;
  return hdr ? { ...profile, pictureHdr: hdr } : profile;
}

/** Ends the Asset of a deleted Wallpaper, whether or not Asset has announced its end yet. */
export const endAsset = Effect.fn('catalogue.storage.end-asset')(function* (
  storage: SearchStorage,
  index: string,
  {
    assetId,
    wallpaperId,
    deletedAt,
  }: { readonly assetId: string; readonly wallpaperId: string; readonly deletedAt: string }
) {
  const { written } = yield* writeConditionally(storage, {
    index,
    id: assetId,
    decode: decodeEndable,
    identifies: (stored) => stored.assetId === assetId,
    next: (current) =>
      current !== null && 'terminal' in current
        ? null
        : {
            assetId,
            wallpaperId: current?.wallpaperId ?? wallpaperId,
            terminal: true as const,
            deletedAt,
          },
  });
  return written;
});
export const assetEnded = Effect.fnUntraced(function* (
  storage: SearchStorage,
  index: string,
  assetId: string
) {
  const stored = yield* getDocument(storage, index, assetId);
  return stored !== null && (yield* decode(stored))._source.terminal;
});
