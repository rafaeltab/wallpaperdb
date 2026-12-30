import { recordHistogram } from '@wallpaperdb/telemetry';
import { DateTime, Effect, Schema } from 'effect';
import type {
  Profile,
  ProfilePictureHdr,
  ProfileSearchSelection,
} from '../../capabilities/catalogue/index.js';
import type { AssetSnapshot } from '../../capabilities/projection/index.js';
import {
  getDocument,
  SearchProtocolError,
  SearchRequestError,
  type SearchStorage,
} from './conditional-write.js';
import {
  profileBatchResponse,
  profileDiscoveryResponse,
  profileResponse,
  profileSearchResponse,
  toProfile,
} from './documents.js';
import { assetRecord, assetRecordResponse } from './projection-records.js';
import { recordTelemetry } from './telemetry.js';

const assetBatchResponse = Schema.decodeUnknownEffect(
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

const readPictureHdrs = Effect.fnUntraced(function* (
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
    const record = (yield* assetRecordResponse(stored))._source;
    const hdr = record.terminal ? undefined : profilePictureHdr(record.snapshot);
    if (hdr) map.set(record.assetId, hdr);
    return map;
  }
  const result = yield* storage.request(() =>
    storage.client.mget({ index, body: { ids: unique } })
  );
  const { docs } = yield* assetBatchResponse(result.body);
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

function withPictureHdr<T extends Pick<Profile, 'pictureAssetId'>>(
  profile: T,
  hdrs: ReadonlyMap<string, ProfilePictureHdr>
): T & { pictureHdr?: ProfilePictureHdr } {
  const hdr = profile.pictureAssetId ? hdrs.get(profile.pictureAssetId) : undefined;
  return hdr ? { ...profile, pictureHdr: hdr } : profile;
}

function activeAliasFilter(now: string) {
  return {
    bool: {
      should: [
        { bool: { must_not: { exists: { field: 'aliases.expiresAt' } } } },
        { range: { 'aliases.expiresAt': { gt: now } } },
      ],
      minimum_should_match: 1,
    },
  };
}

function aliasClaimSearch(handle: string, now: string) {
  const filter = {
    bool: { filter: [{ term: { 'aliases.handle': handle } }, activeAliasFilter(now)] },
  };
  return {
    query: { nested: { path: 'aliases', query: filter } },
    sort: [
      {
        'aliases.claimGeneration': {
          order: 'desc',
          mode: 'max',
          nested: { path: 'aliases', filter },
        },
      },
    ],
    size: 1,
  };
}

function profileSearchBody(selection: ProfileSearchSelection, now: string) {
  const aliasMatch = (query: Record<string, unknown>) => ({
    nested: {
      path: 'aliases',
      score_mode: 'none',
      query: { bool: { filter: [query, activeAliasFilter(now)] } },
    },
  });
  const tiers = [
    { term: { handle: selection.query } },
    { prefix: { handle: selection.query } },
    aliasMatch({ term: { 'aliases.handle': selection.query } }),
    aliasMatch({ prefix: { 'aliases.handle': selection.query } }),
    { match_phrase_prefix: { displayName: selection.query } },
    { match: { displayName: { query: selection.query, fuzziness: 'AUTO', operator: 'and' } } },
  ];
  return {
    query: {
      dis_max: {
        tie_breaker: 0,
        queries: tiers.map((filter, index) => ({
          constant_score: { filter, boost: tiers.length - index },
        })),
      },
    },
    sort: [{ _score: 'desc' }, { id: 'asc' }],
    size: selection.size,
    search_after: selection.searchAfter,
  };
}

interface ProfileReadIndices {
  readonly profiles: string;
  readonly assetCapabilities: string;
}

export const readProfile = Effect.fnUntraced(function* (
  storage: SearchStorage,
  indices: ProfileReadIndices,
  id: string
) {
  const result = yield* getDocument(storage, indices.profiles, id);
  if (result === null) return null;
  const found = toProfile((yield* profileResponse(result))._source);
  if (found === null) return null;
  const hdrs = found.pictureAssetId
    ? yield* readPictureHdrs(storage, indices.assetCapabilities, [found.pictureAssetId])
    : new Map();
  return withPictureHdr(found, hdrs);
});

export const readProfileByHandle = Effect.fnUntraced(function* (
  storage: SearchStorage,
  indices: ProfileReadIndices,
  handle: string
) {
  const normalized = handle.toLowerCase();
  const now = DateTime.formatIso(yield* DateTime.now);
  const [currentResult, aliasResult] = yield* Effect.all(
    [
      storage.request(() =>
        storage.client.search({
          index: indices.profiles,
          body: {
            query: { term: { handle: normalized } },
            sort: [{ claimGeneration: 'desc' }],
            size: 1,
          },
        })
      ),
      storage.request(() =>
        storage.client.search({
          index: indices.profiles,
          body: aliasClaimSearch(normalized, now),
        })
      ),
    ],
    { concurrency: 2 }
  );
  const current = (yield* profileSearchResponse(currentResult.body)).hits.hits[0];
  const alias = (yield* profileSearchResponse(aliasResult.body)).hits.hits[0];
  const found =
    alias && (!current || alias.sort[0] > current.sort[0])
      ? alias._source
      : (current?._source ?? null);
  if (!found) return null;
  const hdrs = found.pictureAssetId
    ? yield* readPictureHdrs(storage, indices.assetCapabilities, [found.pictureAssetId])
    : new Map();
  return withPictureHdr(found, hdrs);
});

export const readSearchProfiles = Effect.fnUntraced(function* (
  storage: SearchStorage,
  indices: ProfileReadIndices,
  selection: ProfileSearchSelection
) {
  const now = DateTime.formatIso(yield* DateTime.now);
  const result = yield* storage.request(() =>
    storage.client.search({
      index: indices.profiles,
      body: profileSearchBody(selection, now),
    })
  );
  const { hits } = yield* profileDiscoveryResponse(result.body);
  const hdrs = yield* readPictureHdrs(
    storage,
    indices.assetCapabilities,
    hits.hits.flatMap((hit) => (hit._source.pictureAssetId ? [hit._source.pictureAssetId] : []))
  );
  yield* recordTelemetry(() =>
    recordHistogram('opensearch.search.results', hits.hits.length, {
      'opensearch.index': indices.profiles,
    })
  );
  return {
    entries: hits.hits.map((hit) => ({
      profile: withPictureHdr(hit._source, hdrs),
      cursor: [...hit.sort],
    })),
  };
});

export const readProfiles = Effect.fnUntraced(function* (
  storage: SearchStorage,
  indices: ProfileReadIndices,
  ids: string[]
) {
  if (ids.length === 0) return [];
  const result = yield* storage.request(() =>
    storage.client.mget({ index: indices.profiles, body: { ids } })
  );
  const { docs } = yield* profileBatchResponse(result.body);
  if (docs.length !== ids.length)
    return yield* new SearchRequestError({
      cause: new SearchProtocolError({ message: 'Invalid profile batch response' }),
    });
  const profiles = docs.map((document) => (document.found ? toProfile(document._source) : null));
  const hdrs = yield* readPictureHdrs(
    storage,
    indices.assetCapabilities,
    profiles.flatMap((profile) => (profile?.pictureAssetId ? [profile.pictureAssetId] : []))
  );
  return profiles.map((profile) => (profile ? withPictureHdr(profile, hdrs) : null));
});
