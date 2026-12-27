import { DateTime, Effect } from 'effect';
import type {
  Catalogue,
  CatalogueCursors,
  CursorValue,
} from '../../../src/capabilities/catalogue/index.js';

export type CatalogueOutcome<A> =
  | { readonly _tag: 'Ok'; readonly value: A }
  | { readonly _tag: 'Unavailable'; readonly cause: unknown };

export type ProfileByHandleLookup = Effect.Success<ReturnType<Catalogue['profileByHandle']>>;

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
