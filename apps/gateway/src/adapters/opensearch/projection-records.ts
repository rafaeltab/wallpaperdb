import { createHash } from 'node:crypto';
import { DateTime, Schema } from 'effect';
import {
  COLOR_UTILITY_VERSION,
  encodeColorUtilities,
  type Profile,
} from '../../capabilities/catalogue/index.js';
import {
  type AssetSnapshot,
  compatibleMeasurements,
  type ProjectionChange,
} from '../../capabilities/projection/index.js';
import {
  assetSnapshot,
  type ProfileTombstone,
  positiveInteger,
  supersedes,
  timestamp,
  versionOf,
  wallpaperAsset,
  wallpaperAssetDocument,
} from './documents.js';
import { outputDocuments } from './rendition-filter.js';

const storedFields = {
  _index: Schema.NonEmptyString,
  _id: Schema.NonEmptyString,
  _seq_no: Schema.Int,
  _primary_term: Schema.Int,
};

const measuredColorsFields = {
  descriptor: Schema.Struct({
    version: Schema.String,
    sampleCount: Schema.Int,
    layers: Schema.Array(
      Schema.Struct({
        cutoff: Schema.Number,
        coverage: Schema.Array(Schema.Int),
        quality: Schema.Array(Schema.Number),
      })
    ),
    named: Schema.Record(
      Schema.String,
      Schema.Struct({ coverage: Schema.Int, quality: Schema.Number })
    ),
  }),
  provenance: Schema.Struct({
    referenceCommit: Schema.String,
    anchorsSha256: Schema.String,
    originalSha256: Schema.String,
  }),
};

const colorSnapshot = Schema.Struct({
  ...measuredColorsFields,
  original: Schema.Struct({
    owner: Schema.Literal('asset'),
    assetId: Schema.NonEmptyString,
    sourceId: Schema.NonEmptyString,
  }),
}).check(Schema.makeFilter((value) => compatibleMeasurements(value)));

const liveWallpaper = Schema.Struct({
  wallpaperId: Schema.NonEmptyString,
  userId: Schema.optionalKey(Schema.NonEmptyString),
  uploadedAt: Schema.optionalKey(timestamp),
  /** Wallpaper's version of the publication. Asset's revision is part of `asset`. */
  wpVer: Schema.optionalKey(positiveInteger),
  updatedAt: timestamp,
  asset: Schema.optionalKey(wallpaperAsset),
  colorOrder: Schema.optionalKey(Schema.String),
  colorReady: Schema.optionalKey(Schema.Literal(COLOR_UTILITY_VERSION)),
  colorSnapshot: Schema.optionalKey(colorSnapshot),
  /** Color Extractor's revision of the snapshot of an Asset. */
  colorVer: Schema.optionalKey(positiveInteger),
}).check(
  Schema.makeFilter((document) => {
    if (document.colorSnapshot === undefined)
      return document.colorReady === undefined && document.colorOrder === undefined;
    return document.colorReady === COLOR_UTILITY_VERSION && document.colorOrder !== undefined;
  })
);

/** All that remains of a deleted Wallpaper. It names no contributor and never changes. */
const wallpaperTombstone = Schema.Struct({
  wallpaperId: Schema.NonEmptyString,
  deleted: Schema.Literal(true),
  deletedAt: timestamp,
});

const storedWallpaper = Schema.Union([wallpaperTombstone, liveWallpaper]);
const deletableWallpaper = Schema.Union([
  wallpaperTombstone,
  Schema.Struct({ wallpaperId: Schema.NonEmptyString }),
]);

export type LiveWallpaper = typeof liveWallpaper.Type;
export type StoredWallpaper = typeof storedWallpaper.Type;
export type DeletableWallpaper = typeof deletableWallpaper.Type;

export const storedWallpaperResponse = Schema.decodeUnknownEffect(
  Schema.Struct({ ...storedFields, _source: storedWallpaper })
);

/** A deletion must also succeed for a document that this version can no longer project onto. */
export const deletableWallpaperResponse = Schema.decodeUnknownEffect(
  Schema.Struct({ ...storedFields, _source: deletableWallpaper })
);

export function hasColorBank(wallpaper: StoredWallpaper): boolean {
  return !('deleted' in wallpaper) && wallpaper.colorSnapshot !== undefined;
}

/** The newest measurement of the Source a Wallpaper was published with. */
export type AssetColorsJoined = Omit<
  Extract<ProjectionChange, { _tag: 'AssetColorsMeasured' }>,
  '_tag'
> & { readonly _tag: 'AssetColorsJoined'; readonly wallpaperId: string };

/** What a Wallpaper and its Asset are known to be. Only the publication names the contributor. */
interface AssetJoined {
  readonly _tag: 'AssetJoined';
  readonly occurrence: ProjectionChange['occurrence'];
  readonly wallpaperId: string;
  readonly publication?: { readonly version: number; readonly profileId: string };
  readonly assetId: string;
  readonly snapshot?: AssetSnapshot;
  /** The snapshot can be newer than the occurrence that completes the join. */
  readonly announcedAt?: string;
}

export type WallpaperChange = AssetJoined | AssetColorsJoined;

/** Only a higher revision replaces the stored colors of the Asset's first Default Source. */
function advanceColors(
  snapshot: LiveWallpaper,
  change: AssetColorsJoined,
  order: string
): Partial<LiveWallpaper> | null {
  if (snapshot.colorSnapshot !== undefined && change.revision <= versionOf(snapshot.colorVer))
    return null;
  const { descriptor, provenance } = change;
  return {
    colorOrder: order,
    colorReady: COLOR_UTILITY_VERSION,
    colorVer: change.revision,
    colorSnapshot: {
      descriptor,
      provenance,
      original: { owner: 'asset', assetId: change.assetId, sourceId: change.sourceId },
    },
  };
}

function advanceAsset(
  { userId, wpVer, asset }: LiveWallpaper,
  { publication, assetId, snapshot }: AssetJoined,
  publishedAt: string
): Partial<LiveWallpaper> | null {
  const publishes =
    publication !== undefined && (userId === undefined || publication.version > versionOf(wpVer));
  const advances =
    asset === undefined || (snapshot !== undefined && supersedes(snapshot, asset.snapshot));
  if (!publishes && !advances) return null;
  return {
    ...(publishes
      ? { userId: publication.profileId, uploadedAt: publishedAt, wpVer: publication.version }
      : {}),
    ...(advances ? { asset: wallpaperAssetDocument(assetId, snapshot) } : {}),
  };
}

export function endedWallpaper(
  current: DeletableWallpaper | null,
  { wallpaperId, deletedAt }: { readonly wallpaperId: string; readonly deletedAt: string }
): typeof wallpaperTombstone.Type | null {
  return current !== null && 'deleted' in current
    ? null
    : { wallpaperId, deleted: true, deletedAt };
}

const isoTime = (time: string) => DateTime.formatIso(DateTime.makeUnsafe(time));

export function nextWallpaper(
  current: StoredWallpaper | null,
  change: WallpaperChange
): LiveWallpaper | null {
  if (current !== null && 'deleted' in current) return null;
  const changedAt = isoTime(change.occurrence.occurredAt);
  const announcedAt =
    change._tag === 'AssetJoined' && change.announcedAt !== undefined
      ? isoTime(change.announcedAt)
      : changedAt;
  const snapshot: LiveWallpaper = current ?? {
    wallpaperId: change.wallpaperId,
    updatedAt: changedAt,
  };
  const order = `${change.occurrence.occurredAt}/${JSON.stringify([change.occurrence.source, change.occurrence.id])}`;
  const advanced =
    change._tag === 'AssetJoined'
      ? advanceAsset(snapshot, change, changedAt)
      : advanceColors(snapshot, change, order);
  return (
    advanced && {
      ...snapshot,
      updatedAt: [snapshot.updatedAt, changedAt, announcedAt].sort()[2],
      ...advanced,
    }
  );
}

/** Adds what is only searched. Every write derives it again from the stored facts. */
export function completeWallpaper(wallpaper: StoredWallpaper): object {
  if ('deleted' in wallpaper) return wallpaper;
  const { asset, colorSnapshot: colors } = wallpaper;
  return {
    ...wallpaper,
    ...(asset?.snapshot && { asset: { ...asset, outputs: outputDocuments(asset.snapshot) } }),
    ...(colors && { utilities: encodeColorUtilities(colors.descriptor) }),
  };
}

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

export const assetRecord = Schema.Union([liveAsset, endedAsset]);
export type AssetRecord = typeof assetRecord.Type;

export const assetRecordResponse = Schema.decodeUnknownEffect(
  Schema.Struct({ ...storedFields, _source: assetRecord })
);

/** An Asset must also end when this version can no longer read what it could deliver. */
export const endableAssetResponse = Schema.decodeUnknownEffect(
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

export type AssetChange = Extract<
  ProjectionChange,
  { _tag: 'WallpaperPublished' | 'AssetCapabilitiesAnnounced' }
>;

export function nextAssetRecord(
  current: AssetRecord,
  change: AssetChange,
  now: string
): AssetRecord | null {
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

/** One Wallpaper reference and the newest measurement meet here, whichever arrives first. */
const assetColors = Schema.Struct({
  assetId: Schema.NonEmptyString,
  sourceId: Schema.NonEmptyString,
  wallpaperId: Schema.optionalKey(Schema.NonEmptyString),
  measured: Schema.optionalKey(
    Schema.Struct({
      ...measuredColorsFields,
      revision: Schema.optionalKey(positiveInteger),
      occurrence: Schema.Struct({
        source: Schema.NonEmptyString,
        id: Schema.NonEmptyString,
        occurredAt: timestamp,
      }),
    }).check(Schema.makeFilter((value) => compatibleMeasurements(value)))
  ),
});

export type AssetColors = typeof assetColors.Type;
export type AssetColorChange = Extract<
  ProjectionChange,
  { _tag: 'WallpaperPublished' | 'AssetColorsMeasured' }
>;

export const assetColorsResponse = Schema.decodeUnknownEffect(
  Schema.Struct({ ...storedFields, _source: assetColors })
);

/** Both identities can be as long as a document ID may be. */
export function assetColorsId(assetId: string, sourceId: string): string {
  return createHash('sha256')
    .update(JSON.stringify([assetId, sourceId]))
    .digest('hex');
}

export function nextAssetColors(
  current: AssetColors | null,
  change: AssetColorChange
): AssetColors | null {
  const { assetId, sourceId } = change;
  const document = current ?? { assetId, sourceId };
  if (change._tag === 'WallpaperPublished')
    return document.wallpaperId === undefined
      ? { ...document, wallpaperId: change.wallpaperId }
      : null;
  const { revision, descriptor, provenance, occurrence } = change;
  return document.measured === undefined || revision > versionOf(document.measured.revision)
    ? { ...document, measured: { revision, descriptor, provenance, occurrence } }
    : null;
}

export function joinedAssetColors(
  document: AssetColors | null,
  assetId: string,
  sourceId: string
): AssetColorsJoined | null {
  if (document?.wallpaperId === undefined || document.measured === undefined) return null;
  return {
    _tag: 'AssetColorsJoined',
    wallpaperId: document.wallpaperId,
    assetId,
    sourceId,
    ...document.measured,
    revision: versionOf(document.measured.revision),
  };
}

export function profileUpdate(document: Profile | ProfileTombstone) {
  return {
    scripted_upsert: true,
    script: {
      lang: 'painless',
      source: `
        if (ctx.op == 'create' || params.document.version > ctx._source.version) {
          ctx._source = params.document;
        } else { ctx.op = 'none'; }
      `,
      params: { document },
    },
    upsert: document,
  };
}

export function expiredTombstones(instant: string) {
  return { query: { range: { deletedAt: { lte: instant } } } };
}

/** Version conflicts are other writers' changes, which the next sweep sees. */
export const removalResponse = Schema.decodeUnknownEffect(
  Schema.Struct({
    timed_out: Schema.Literal(false),
    deleted: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    failures: Schema.Tuple([]),
  })
);
