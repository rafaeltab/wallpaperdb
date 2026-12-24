import { SourceStore } from '../../src/capabilities/sources/index.js';

/** Replaces an Asset's Sources; the ones it had keep their bytes until `retainedUntil`. */
export const setSources = (
  assetId: string,
  sourceIds: readonly string[],
  retainedUntil = new Date()
) =>
  SourceStore.use((store) =>
    store.transact(assetId, null, (state) => {
      if (!state) throw new Error('Expected Asset');
      const retirements = state.sources
        .filter(({ sourceId }) => !sourceIds.includes(sourceId))
        .map(({ sourceId }) => ({ sourceId, evidenceExpiresAt: retainedUntil.toISOString() }));
      state.sources = sourceIds.map((sourceId) => ({
        sourceId,
        layout: 'asset-layout-1' as const,
        facts: {
          digest: 'a'.repeat(64),
          byteLength: 4,
          mimeType: 'image/png' as const,
          model: 'sdr-png' as const,
          width: 2,
          height: 2,
        },
      }));
      return { state, retirements, result: undefined };
    })
  );
