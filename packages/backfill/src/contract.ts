import { z } from "zod";

const entityId = z.string().min(1).max(512);

/** Cursors travel in the body because they can hold a Profile ID, and URLs reach logs and traces. */
export const backfillRequestSchema = z
  .object({
    limit: z.number().int().min(1).max(200),
    /** The `nextCursor` of the previous page; absent for the first page. */
    cursor: entityId.optional(),
  })
  .strict();
export type BackfillRequest = z.infer<typeof backfillRequestSchema>;

/** A decimal string lets an owner's revision exceed the safe integers of JavaScript. It has at most
 * 18 digits, so it fits a signed 64-bit integer. Compare it numerically, never as text. */
const revision = z.union([
  z.number().int().positive().safe(),
  z.string().regex(/^[1-9][0-9]{0,17}$/),
]);

export const backfillPageSchema = z.object({
  entities: z.array(
    z
      .object({
        id: entityId,
        /** Grows with every change to the entity, including its deletion. */
        revision,
        snapshot: z.unknown(),
      })
      .refine((entity) => entity.snapshot !== undefined, "The snapshot is missing")
  ),
  /** Absent on the last page. Callers treat it as opaque. */
  nextCursor: entityId.optional(),
});
export type BackfillPage = z.infer<typeof backfillPageSchema>;

export interface BackfillEntity {
  readonly id: string;
  readonly revision: number | string;
  readonly snapshot: unknown;
}

export function backfillPath(collection: string): string {
  return `/internal/backfill/${collection}`;
}
