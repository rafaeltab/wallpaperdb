import { Effect } from 'effect';
import type {
  AnalysisInputNotice,
  AnalysisInputOutboxPort,
  AnalysisInputStorePort,
} from '../../src/capabilities/analysis-inputs/index.js';
import type { SourceFacts } from '../../src/capabilities/sources/index.js';

/** In-memory admission with the lifecycle changes that decide it. */
export function controlledAnalysisInputs() {
  const inputs = new Map<string, AnalysisInputNotice>();
  const facts = new Map<string, SourceFacts>();
  const expiries = new Map<string, number>();
  const deleted = new Set<string>();
  const published = new Set<string>();
  const protections = new Map<string, { sourceId: string; expiresAt: number }>();
  const port: AnalysisInputStorePort = {
    admit: ({ analysisInputId, purpose, now, protection }) =>
      Effect.sync(() => {
        const input = inputs.get(analysisInputId);
        if (!input || input.purpose !== purpose) return { kind: 'unknown' };
        if (deleted.has(input.assetId)) return { kind: 'deleted' };
        const source = facts.get(input.sourceId);
        if (!source || (expiries.get(input.sourceId) ?? Number.POSITIVE_INFINITY) <= now)
          return { kind: 'unavailable' };
        if (protection)
          protections.set(protection.readId, {
            sourceId: input.sourceId,
            expiresAt: protection.expiresAt,
          });
        const { mimeType, byteLength, digest } = source;
        return {
          kind: 'available',
          input: {
            analysisInputId,
            assetId: input.assetId,
            sourceId: input.sourceId,
            facts: { mimeType, byteLength, digest },
          },
        };
      }),
  };
  const outbox: AnalysisInputOutboxPort = {
    pending: (limit) =>
      Effect.sync(() =>
        [...inputs.values()].filter((i) => !published.has(i.analysisInputId)).slice(0, limit)
      ),
    published: (id) =>
      Effect.sync(() => {
        published.add(id);
      }),
  };
  return {
    port,
    outbox,
    protections,
    accept: async (input: AnalysisInputNotice, source: SourceFacts) => {
      inputs.set(input.analysisInputId, input);
      facts.set(input.sourceId, source);
    },
    retire: async (_assetId: string, sourceId: string, expiresAt: number) => {
      expiries.set(sourceId, expiresAt);
    },
    reclaim: async (_assetId: string, sourceId: string) => {
      facts.delete(sourceId);
    },
    deleteAsset: async (assetId: string) => {
      deleted.add(assetId);
    },
  };
}
