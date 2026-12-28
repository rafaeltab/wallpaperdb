import { DateTime, Effect } from 'effect';
import type {
  Catalogue,
  CatalogueCursors,
  CatalogueUnavailable,
  CursorValue,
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

export type ProfileByHandleLookup = Effect.Success<ReturnType<Catalogue['profileByHandle']>>;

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

/** Catalogue reads answered by a Catalogue service running in this process. */
export abstract class CatalogueServiceQueries {
  protected abstract get catalogue(): Catalogue;

  getWallpaper(id: string) {
    return captureCatalogue(this.catalogue.wallpaper(id));
  }

  browseWallpapers(query: SearchWallpapers = {}) {
    return captureCatalogue(this.catalogue.search(query));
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
