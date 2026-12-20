import { eq } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/node-postgres';
import { Data, type Effect } from 'effect';
import { z } from 'zod';
import type { BulkGenerationFailure, PlanScope } from '../../capabilities/bulk-generation/index.js';
import { assetConfiguration } from '../../db/schema.js';

export type Database = ReturnType<typeof drizzle>;
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];
/** Runs one named database operation, translating its failure. */
export type Persist = <A>(
  operation: string,
  work: (db: Database) => Promise<A>
) => Effect.Effect<A, BulkGenerationFailure>;

export class BulkGenerationPersistenceError extends Data.TaggedError(
  'BulkGenerationPersistenceError'
)<{
  readonly message: string;
}> {}

export const scopeSchema: z.ZodType<PlanScope> = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('asset-types'), assetTypes: z.array(z.string()) }),
  z.object({ kind: z.literal('asset-ids'), assetIds: z.array(z.string()) }),
]);

export async function activeRevision(tx: Transaction) {
  const [active] = await tx
    .select({ revision: assetConfiguration.materializationRevision })
    .from(assetConfiguration)
    .where(eq(assetConfiguration.id, 1))
    .for('share');
  return active?.revision ?? null;
}
