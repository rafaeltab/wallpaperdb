import { and, eq, isNull } from 'drizzle-orm';
import type { SourceState } from '../../capabilities/sources/index.js';
import { immutableSources, sourceCleanup } from '../../db/schema.js';
import {
  SourcePersistenceError,
  type SourceChange,
  type SourceTransaction,
} from './acceptance-rows.js';

export interface CleanupIdentity {
  assetId: string;
  applicationId: string;
}

export async function persistRetirements(
  tx: SourceTransaction,
  state: SourceState,
  { assetId, applicationId }: CleanupIdentity,
  priorSources: readonly string[],
  changed: Pick<SourceChange, 'retirement' | 'retirements' | 'cleanupContext'>
) {
  for (const { sourceId, evidenceExpiresAt } of [
    ...(changed.retirement ? [changed.retirement] : []),
    ...(changed.retirements ?? []),
  ]) {
    if (
      !priorSources.includes(sourceId) ||
      state.sources.some((source) => source.sourceId === sourceId)
    )
      throw new SourcePersistenceError({ message: 'Invalid Source retirement' });
    const retired = await tx
      .update(immutableSources)
      .set({ evidenceExpiresAt: new Date(evidenceExpiresAt) })
      .where(
        and(
          eq(immutableSources.id, sourceId),
          eq(immutableSources.assetId, assetId),
          isNull(immutableSources.evidenceExpiresAt)
        )
      )
      .returning({ id: immutableSources.id });
    if (retired.length !== 1)
      throw new SourcePersistenceError({ message: 'Source already retired' });
    await tx
      .insert(sourceCleanup)
      .values({
        id: `source:${sourceId}`,
        context: changed.cleanupContext,
        assetId,
        applicationId,
        target: { kind: 'source', assetId, sourceId },
        dueAt: new Date(evidenceExpiresAt),
      })
      .onConflictDoUpdate({
        target: sourceCleanup.id,
        set: { dueAt: new Date(evidenceExpiresAt), context: changed.cleanupContext },
      });
  }
}
