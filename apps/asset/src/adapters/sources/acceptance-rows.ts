import type { drizzle } from 'drizzle-orm/node-postgres';
import { Data } from 'effect';
import type { SourceStorePort } from '../../capabilities/sources/index.js';
import { analysisInputs, sourceAcceptanceOutbox } from '../../db/schema.js';

export class SourcePersistenceError extends Data.TaggedError('SourcePersistenceError')<{
  readonly message: string;
}> {}
export type SourceTransaction = Parameters<
  Parameters<ReturnType<typeof drizzle>['transaction']>[0]
>[0];
export type SourceChange = ReturnType<Parameters<SourceStorePort['transact']>[2]>;

async function persistConfirmation(
  tx: SourceTransaction,
  assetId: string,
  state: SourceChange['state'],
  confirmation: NonNullable<SourceChange['confirmation']>
) {
  if (
    !state ||
    confirmation.assetId !== assetId ||
    confirmation.applicationId !== state.asset.applicationId
  )
    throw new SourcePersistenceError({ message: 'Invalid Source confirmation' });
  await tx
    .insert(sourceAcceptanceOutbox)
    .values({ id: confirmation.id, confirmation })
    .onConflictDoNothing();
}

async function persistAnalysisInput(
  tx: SourceTransaction,
  assetId: string,
  state: SourceChange['state'],
  input: NonNullable<SourceChange['analysisInput']>
) {
  if (state?.initialAnalysisSourceId !== input.sourceId)
    throw new SourcePersistenceError({ message: 'Analysis input must be the first Default' });
  // The unique Asset makes a second first acceptance a conflict, never a replacement.
  await tx.insert(analysisInputs).values({
    id: input.analysisInputId,
    assetId,
    sourceId: input.sourceId,
    purpose: input.purpose,
    context: input.context,
  });
}

/** Outbox facts that commit with the acceptance that caused them. */
export async function persistAcceptance(
  tx: SourceTransaction,
  assetId: string,
  changed: SourceChange
) {
  if (changed.confirmation)
    await persistConfirmation(tx, assetId, changed.state, changed.confirmation);
  if (changed.analysisInput)
    await persistAnalysisInput(tx, assetId, changed.state, changed.analysisInput);
}
