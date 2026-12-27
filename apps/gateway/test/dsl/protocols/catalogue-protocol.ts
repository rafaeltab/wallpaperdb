import { DateTime, Effect, Layer } from 'effect';
import {
  Catalogue,
  CatalogueCursors,
  CatalogueRead,
  CatalogueUnavailable,
  type CursorValue,
  type Profile,
  type ProfileSearchBatch,
  type ProfileSearchOutcome,
  type ProfileSearchSelection,
  type SearchBatch,
  type SearchOutcome,
  type SearchProfiles,
  type SearchSelection,
  type SearchWallpapers,
  type Wallpaper,
  catalogueLayer,
} from '../../../src/capabilities/catalogue/index.js';

export type CatalogueOutcome<A> =
  | { readonly _tag: 'Ok'; readonly value: A }
  | { readonly _tag: 'Unavailable'; readonly cause: unknown };

export type ProfileByHandleLookup = Effect.Success<ReturnType<Catalogue['profileByHandle']>>;

export interface CatalogueProtocol {
  searchWallpapers(query: SearchWallpapers): Promise<CatalogueOutcome<SearchOutcome>>;
  searchProfiles(query: SearchProfiles): Promise<CatalogueOutcome<ProfileSearchOutcome>>;
  getWallpaper(id: string): Promise<CatalogueOutcome<Wallpaper | null>>;
  getProfile(id: string): Promise<CatalogueOutcome<Profile | null>>;
  getProfileByHandle(handle: string): Promise<CatalogueOutcome<ProfileByHandleLookup>>;
  getProfiles(ids: string[]): Promise<CatalogueOutcome<Array<Profile | null>>>;
}

class ControlledCatalogueRead implements CatalogueRead {
  selections: SearchSelection[] = [];
  response: SearchBatch = { entries: [], total: 0 };
  profileSelections: ProfileSearchSelection[] = [];
  profileResponse: ProfileSearchBatch = { entries: [] };
  wallpapers = new Map<string, Wallpaper>();
  profileSnapshots = new Map<string, Profile>();
  unavailable = false;

  search(selection: SearchSelection) {
    this.selections.push(selection);
    return this.read(this.response);
  }

  searchProfiles(selection: ProfileSearchSelection) {
    this.profileSelections.push(selection);
    return this.read(this.profileResponse);
  }

  wallpaper(id: string) {
    return this.read(this.wallpapers.get(id) ?? null);
  }

  profile(id: string) {
    return this.read(this.profileSnapshots.get(id) ?? null);
  }

  readonly profileByHandle = Effect.fnUntraced(function* (
    this: ControlledCatalogueRead,
    handle: string
  ) {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const matches = [...this.profileSnapshots.values()].flatMap((profile) => [
      ...(profile.handle === handle
        ? [{ profile, generation: profile.claimGeneration, current: true }]
        : []),
      ...(profile.aliases ?? [])
        .filter(
          (alias) =>
            alias.handle === handle &&
            (!alias.expiresAt || DateTime.toEpochMillis(DateTime.makeUnsafe(alias.expiresAt)) > now)
        )
        .map((alias) => ({ profile, generation: alias.claimGeneration, current: false })),
    ]);
    matches.sort(
      (left, right) =>
        right.generation - left.generation || Number(right.current) - Number(left.current)
    );
    return yield* this.read(matches[0]?.profile ?? null);
  });

  profiles(ids: string[]) {
    return this.read(ids.map((id) => this.profileSnapshots.get(id) ?? null));
  }

  private read<T>(value: T): Effect.Effect<T, CatalogueUnavailable> {
    return this.unavailable
      ? Effect.fail(new CatalogueUnavailable({ cause: 'controlled outage' }))
      : Effect.succeed(value);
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

function captureUnavailable<A>(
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

export class InProcessCatalogueProtocol implements CatalogueProtocol {
  constructor(
    readonly catalogue: Catalogue,
    readonly read: ControlledCatalogueRead,
    readonly cursors: ControlledCursors
  ) {}

  get wallpaperSelections(): readonly SearchSelection[] {
    return this.read.selections;
  }

  get profileSelections(): readonly ProfileSearchSelection[] {
    return this.read.profileSelections;
  }

  setWallpaperSearchResult(entries: SearchBatch['entries'], total = entries.length): void {
    this.read.response = { entries, total };
  }

  setProfileSearchResult(entries: ProfileSearchBatch['entries']): void {
    this.read.profileResponse = { entries };
  }

  storeWallpaper(item: Wallpaper): void {
    this.read.wallpapers.set(item.wallpaperId, item);
  }

  storeProfile(item: Profile): void {
    this.read.profileSnapshots.set(item.id, item);
  }

  simulateOutage(unavailable = true): void {
    this.read.unavailable = unavailable;
  }

  encodeCursor(values: CursorValue[]): Promise<string> {
    return Effect.runPromise(this.cursors.encode(values));
  }

  decodeCursor(cursor: string) {
    return Effect.runPromise(this.cursors.decode(cursor));
  }

  searchWallpapers(query: SearchWallpapers) {
    return captureUnavailable(this.catalogue.search(query));
  }

  searchProfiles(query: SearchProfiles) {
    return captureUnavailable(this.catalogue.searchProfiles(query));
  }

  getWallpaper(id: string) {
    return captureUnavailable(this.catalogue.wallpaper(id));
  }

  getProfile(id: string) {
    return captureUnavailable(this.catalogue.profile(id));
  }

  getProfileByHandle(handle: string) {
    return captureUnavailable(this.catalogue.profileByHandle(handle));
  }

  getProfiles(ids: string[]) {
    return captureUnavailable(this.catalogue.profiles(ids));
  }
}

export function createInProcessCatalogueEffect(): Effect.Effect<InProcessCatalogueProtocol> {
  return Effect.gen(function* () {
    const read = new ControlledCatalogueRead();
    const cursors = new ControlledCursors();
    const layer = catalogueLayer().pipe(
      Layer.provide(
        Layer.mergeAll(Layer.succeed(CatalogueRead, read), Layer.succeed(CatalogueCursors, cursors))
      )
    );
    const catalogue = yield* Effect.service(Catalogue).pipe(Effect.provide(layer));
    return new InProcessCatalogueProtocol(catalogue, read, cursors);
  });
}

export async function createInProcessCatalogueProtocol(): Promise<InProcessCatalogueProtocol> {
  return Effect.runPromise(createInProcessCatalogueEffect());
}
