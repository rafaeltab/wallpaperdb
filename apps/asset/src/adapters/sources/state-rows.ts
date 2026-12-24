import type { SourceState } from '../../capabilities/sources/index.js';
import type { assetSourceState, ownedAssets } from '../../db/schema.js';

/** The Asset's stored or initial Source state, or null once deletion has taken its owner. */
export function liveSourceState(
  asset: typeof ownedAssets.$inferSelect | undefined,
  record: typeof assetSourceState.$inferSelect | undefined
): SourceState | null {
  if (!asset || asset.deletedAt !== null || asset.ownerSubject === null) return null;
  return {
    ...(record?.state ?? {
      sourceSetRevision: '0',
      deliveryRevision: '0',
      defaultSourceId: null,
      initialAnalysisSourceId: null,
      sources: [],
      candidates: [],
      nonterminalCandidateCount: 0,
    }),
    asset: {
      id: asset.id,
      applicationId: asset.applicationId,
      assetType: asset.assetType,
      owner: { namespace: asset.ownerNamespace, subject: asset.ownerSubject },
    },
  };
}
