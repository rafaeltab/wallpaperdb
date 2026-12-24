import { randomUUID } from 'node:crypto';
import { Effect } from 'effect';
import { expect, it, type TestOptions } from 'vitest';
import type {
  AnalysisInputNotice,
  AnalysisInputOutboxPort,
  AnalysisInputStorePort,
} from '../../src/capabilities/analysis-inputs/index.js';
import type { SourceFacts } from '../../src/capabilities/sources/index.js';

export interface AnalysisInputStoreFixture {
  readonly port: AnalysisInputStorePort;
  readonly outbox: AnalysisInputOutboxPort;
  readonly accept: (input: AnalysisInputNotice, facts: SourceFacts) => Promise<unknown>;
  readonly retire: (assetId: string, sourceId: string, expiresAt: number) => Promise<unknown>;
  readonly reclaim: (assetId: string, sourceId: string) => Promise<unknown>;
  readonly deleteAsset: (assetId: string) => Promise<unknown>;
}
export const analysisFacts: SourceFacts = {
  model: 'sdr-png',
  mimeType: 'image/png',
  width: 1920,
  height: 1080,
  byteLength: 4,
  digest: 'd'.repeat(64),
};
export function analysisNotice(): AnalysisInputNotice {
  const id = randomUUID();
  return {
    analysisInputId: `analysis_${id}`,
    assetId: `asset_${id}`,
    sourceId: `source_${id}`,
    purpose: 'wallpaper-colors',
    acceptedAt: '2026-12-24T10:00:00.000Z',
    context: { occurrence: { source: 'https://test/author', id: `accept-${id}` } },
  };
}
export function analysisInputStoreContract(
  classification: TestOptions,
  open: () => AnalysisInputStoreFixture
) {
  const now = Date.parse('2026-12-24T12:00:00.000Z');
  const admit = (analysisInputId: string, at = now) =>
    Effect.runPromise(open().port.admit({ analysisInputId, purpose: 'wallpaper-colors', now: at }));

  it('resolves only the bound Source and its safe facts', classification, async () => {
    const input = analysisNotice();
    await open().accept(input, analysisFacts);
    expect(await admit(input.analysisInputId)).toEqual({
      kind: 'available',
      input: {
        analysisInputId: input.analysisInputId,
        assetId: input.assetId,
        sourceId: input.sourceId,
        facts: { mimeType: 'image/png', byteLength: 4, digest: 'd'.repeat(64) },
      },
    });
  });

  it('knows no input by its Asset, its Source or a guess', classification, async () => {
    const input = analysisNotice();
    await open().accept(input, analysisFacts);
    for (const id of [input.assetId, input.sourceId, 'analysis_guess'])
      expect(await admit(id)).toEqual({ kind: 'unknown' });
  });

  it('keeps a retired Source readable only until its recorded expiry', classification, async () => {
    const input = analysisNotice();
    await open().accept(input, analysisFacts);
    await open().retire(input.assetId, input.sourceId, now + 1000);
    expect(await admit(input.analysisInputId, now + 999)).toMatchObject({ kind: 'available' });
    expect(await admit(input.analysisInputId, now + 1000)).toEqual({ kind: 'unavailable' });
  });

  it('reports reclaimed bytes as unavailable', classification, async () => {
    const input = analysisNotice();
    await open().accept(input, analysisFacts);
    await open().retire(input.assetId, input.sourceId, now - 1);
    await open().reclaim(input.assetId, input.sourceId);
    expect(await admit(input.analysisInputId)).toEqual({ kind: 'unavailable' });
  });

  it('denies a deleted Asset even while its bytes remain', classification, async () => {
    const input = analysisNotice();
    await open().accept(input, analysisFacts);
    await open().deleteAsset(input.assetId);
    expect(await admit(input.analysisInputId)).toEqual({ kind: 'deleted' });
  });

  it('retains an acceptance for publication until it is confirmed', classification, async () => {
    const { outbox, accept } = open();
    const input = analysisNotice();
    await accept(input, analysisFacts);
    const pending = async () =>
      (await Effect.runPromise(outbox.pending(100))).filter(
        (notice) => notice.analysisInputId === input.analysisInputId
      );
    expect(await pending()).toEqual([input]);
    await Effect.runPromise(outbox.published(input.analysisInputId));
    await Effect.runPromise(outbox.published(input.analysisInputId));
    expect(await pending()).toEqual([]);
  });
}
