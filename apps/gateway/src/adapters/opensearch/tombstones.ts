import { Schema } from 'effect';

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
