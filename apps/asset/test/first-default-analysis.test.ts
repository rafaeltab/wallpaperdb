import { Effect } from 'effect';
import { expect, it } from 'vitest';
import type { AcceptedAnalysisInput } from '../src/capabilities/sources/index.js';
import { contractSourceState } from './contracts/source-store.js';
import { controlledBytes } from './fixtures/controlled-bytes.js';
import { controlledSources } from './fixtures/controlled-sources.js';
import { sourceOwner, sourcesHarness } from './fixtures/sources-harness.js';
import { capabilityTests } from './helpers/tags.js';

function harness(assetType: 'wallpaper' | 'picture' = 'wallpaper') {
  const offered: AcceptedAnalysisInput[] = [];
  const store = controlledSources(
    { ...contractSourceState, asset: { ...contractSourceState.asset, assetType } },
    () => 'revision-1',
    (change) =>
      Effect.sync(() => {
        if (change.analysisInput) offered.push(change.analysisInput);
      })
  );
  return { offered, store, sources: sourcesHarness(store.port, controlledBytes()) };
}
const asset = 'asset_contract';

it(
  'offers exactly the winning Source when two first acceptances race',
  capabilityTests,
  async () => {
    const { offered, store, sources } = harness();
    try {
      const candidates = [
        await sources.prepare(asset, 'one', { operation: 'add' }, '0'),
        await sources.prepare(asset, 'two', { operation: 'add' }, '0'),
      ];
      const outcomes = await Promise.all(candidates.map((candidate) => candidate.accept()));
      expect(outcomes.map((outcome) => outcome.kind).sort()).toEqual(['candidate', 'rejected']);
      expect(offered).toMatchObject([
        { purpose: 'wallpaper-colors', sourceId: store.state.defaultSourceId },
      ]);
      await Promise.all(candidates.map((candidate) => candidate.accept()));
      expect(offered).toHaveLength(1);
    } finally {
      await sources.dispose();
    }
  }
);

it(
  'never offers another Source after an addition, Default change, replacement or withdrawal',
  capabilityTests,
  async () => {
    const { offered, store, sources } = harness();
    try {
      const first = await sources.accept(asset, 'first', { operation: 'add' }, '0');
      const second = await sources.accept(asset, 'second', { operation: 'add' }, '1');
      await sources.run((s) => s.selectDefault(sourceOwner, asset, second, '2'));
      const third = await sources.accept(
        asset,
        'third',
        { operation: 'replace-one', targetSourceId: first },
        store.state.sourceSetRevision
      );
      await sources.run((s) =>
        s.withdraw(sourceOwner, asset, third, store.state.sourceSetRevision, {
          occurrence: { source: 'https://test', id: 'withdraw' },
        })
      );
      expect(store.state.sources.map((source) => source.sourceId)).toEqual([second]);
      expect(store.state.initialAnalysisSourceId).toBe(first);
      expect(offered.map((input) => input.sourceId)).toEqual([first]);
    } finally {
      await sources.dispose();
    }
  }
);

it('offers no Profile picture for color analysis', capabilityTests, async () => {
  const { offered, sources } = harness('picture');
  try {
    await sources.accept(asset, 'face', { operation: 'replace-set' }, '0');
    expect(offered).toEqual([]);
  } finally {
    await sources.dispose();
  }
});
