import { DateTime, Effect } from 'effect';
import type {
  Catalogue,
  CatalogueCursors,
  CatalogueUnavailable,
  CursorValue,
  Profile,
  ProfileSearchOutcome,
  SearchProfiles,
  SearchWallpapers,
} from '../../../src/capabilities/catalogue/index.js';
import type {
  ProjectionOutcome,
  ProjectionUnavailable,
} from '../../../src/capabilities/projection/index.js';

export type CatalogueOutcome<A> =
  | { readonly _tag: 'Ok'; readonly value: A }
  | { readonly _tag: 'Unavailable'; readonly cause: unknown };

export type ProjectionResult =
  | { readonly _tag: 'Ok'; readonly outcome: ProjectionOutcome }
  | { readonly _tag: 'Unavailable'; readonly error: ProjectionUnavailable };

/** Gateway acknowledges an event whether it applied or ignored it, so neither outcome is known. */
export interface AcknowledgedWrite {
  readonly _tag: 'Acknowledged';
}

export type WriteResult = ProjectionResult | AcknowledgedWrite;

/** What GraphQL exposes of a Profile, which leaves out its Handle claims. */
export type PublicProfile = Omit<Profile, 'claimGeneration' | 'aliases'>;

/** A Profile through any driver. Absent claims mean that the driver can't see them. */
export type ObservedProfile = PublicProfile & Partial<Profile>;

export interface WallpaperWithProfile {
  readonly wallpaperId: string;
  readonly profileId: string;
  readonly profile: ObservedProfile | null;
}

type HandleResolution = NonNullable<Effect.Success<ReturnType<Catalogue['profileByHandle']>>>;

export type ProfileByHandleLookup<P = ObservedProfile> =
  | (Omit<HandleResolution, 'profile'> & { readonly profile: P })
  | null;

type FoundProfiles = Extract<ProfileSearchOutcome, { _tag: 'Found' }>;

export type ProfileSearchResult<P = ObservedProfile> =
  | Exclude<ProfileSearchOutcome, FoundProfiles>
  | {
      readonly _tag: 'Found';
      readonly value: Omit<FoundProfiles['value'], 'profiles'> & { readonly profiles: P[] };
    };

export function mapOutcome<A, B>(
  outcome: CatalogueOutcome<A>,
  map: (value: A) => B
): CatalogueOutcome<B> {
  return outcome._tag === 'Ok' ? { _tag: 'Ok', value: map(outcome.value) } : outcome;
}

function captureCatalogue<A>(
  effect: Effect.Effect<A, CatalogueUnavailable>
): Promise<CatalogueOutcome<A>> {
  return Effect.runPromise(
    effect.pipe(
      Effect.map((value): CatalogueOutcome<A> => ({ _tag: 'Ok', value })),
      Effect.catchTag('CatalogueUnavailable', (error) =>
        Effect.succeed<CatalogueOutcome<A>>({ _tag: 'Unavailable', cause: error.cause })
      )
    )
  );
}

export function captureProjection(
  effect: Effect.Effect<ProjectionOutcome, ProjectionUnavailable>
): Promise<ProjectionResult> {
  return Effect.runPromise(
    effect.pipe(
      Effect.map((outcome): ProjectionResult => ({ _tag: 'Ok', outcome })),
      Effect.catchTag('ProjectionUnavailable', (error) =>
        Effect.succeed<ProjectionResult>({ _tag: 'Unavailable', error })
      )
    )
  );
}

export abstract class CatalogueServiceQueries {
  protected abstract get catalogue(): Catalogue;

  getWallpaper(id: string) {
    return captureCatalogue(this.catalogue.wallpaper(id));
  }

  browseWallpapers(query: SearchWallpapers = {}) {
    return captureCatalogue(this.catalogue.search(query));
  }

  browseWallpapersWithProfiles(
    query: Omit<SearchWallpapers, 'after' | 'before' | 'last'> = {}
  ): Promise<CatalogueOutcome<WallpaperWithProfile[]>> {
    const catalogue = this.catalogue;
    return captureCatalogue(
      Effect.gen(function* () {
        const items: WallpaperWithProfile[] = [];
        const seenCursors = new Set<string>();
        const seenWallpapers = new Set<string>();
        let after: string | undefined;
        do {
          const remaining = (query.first ?? Number.POSITIVE_INFINITY) - items.length;
          if (remaining <= 0) break;
          const outcome = yield* catalogue.search({
            ...query,
            first: Math.min(50, remaining),
            after,
          });
          if (outcome._tag !== 'Found') {
            throw new Error(`Catalogue searchWallpapers failed: ${outcome._tag}`);
          }
          const { wallpapers, pageInfo } = outcome.value;
          const seenBefore = seenWallpapers.size;
          for (const wallpaper of wallpapers) seenWallpapers.add(wallpaper.wallpaperId);
          const profiles = yield* catalogue.profiles(wallpapers.map((item) => item.profileId));
          items.push(
            ...wallpapers.map((item, index) => ({
              wallpaperId: item.wallpaperId,
              profileId: item.profileId,
              profile: profiles[index] ?? null,
            }))
          );
          if (pageInfo.hasNextPage) {
            const next = pageInfo.endCursor;
            if (!next) {
              throw new Error('Wallpaper search reported hasNextPage without an endCursor');
            }
            if (seenCursors.has(next) || seenWallpapers.size === seenBefore) {
              throw new Error(
                `Wallpaper search did not advance: it repeated the page before cursor ${next}`
              );
            }
            seenCursors.add(next);
            after = next;
          } else {
            after = undefined;
          }
        } while (after);
        return items;
      })
    );
  }

  getProfile(id: string) {
    return captureCatalogue(this.catalogue.profile(id));
  }

  getProfileByHandle(handle: string) {
    return captureCatalogue(this.catalogue.profileByHandle(handle));
  }

  getProfiles(ids: string[]) {
    return captureCatalogue(this.catalogue.profiles(ids));
  }

  searchProfiles(query: SearchProfiles) {
    return captureCatalogue(this.catalogue.searchProfiles(query));
  }
}

export class ControlledCursors implements CatalogueCursors {
  values = new Map<string, { values: CursorValue[]; issuedAt: number }>();
  private nextCursor = 0;

  constructor(private readonly expirationMs = 60_000) {}

  readonly encode = Effect.fnUntraced(function* (this: ControlledCursors, values: CursorValue[]) {
    const issuedAt = DateTime.toEpochMillis(yield* DateTime.now);
    const cursor = `cursor_${++this.nextCursor}`;
    this.values.set(cursor, { values: [...values], issuedAt });
    return cursor;
  });

  readonly decode = Effect.fnUntraced(function* (this: ControlledCursors, cursor: string) {
    const entry = this.values.get(cursor);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    if (!entry || entry.issuedAt > now || now - entry.issuedAt > this.expirationMs) {
      return { _tag: 'InvalidCursor' as const };
    }
    return { _tag: 'Decoded' as const, values: [...entry.values] };
  });
}
