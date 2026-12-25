import type { CapabilitySnapshot, describeCapabilities } from '../inspection/index.js';
import { canonicalJson } from '../sources/index.js';
import { qualifiedFacts } from './source-classes.js';

/** What a processing support delivers for each kind of Source, limits included. Two supports with
 * equal lists describe every Asset alike. It comes from the qualification itself, so a changed
 * path changes the list without being registered anywhere. */
export function* supportedOutputs(
  describe: ReturnType<typeof describeCapabilities>
): Generator<string> {
  for (const [facts, supplementary] of qualifiedFacts())
    yield JSON.stringify(
      describe({
        assetId: 'any',
        deliveryRevision: '1',
        defaultSourceId: null,
        sources: [
          { sourceId: 'any', facts, inspection: { status: 'inspected', facts: supplementary } },
        ],
      })
    );
}

/** Equal for snapshots that differ only in their revision. */
export const snapshotContent = (snapshot: CapabilitySnapshot) =>
  canonicalJson({ ...snapshot, revision: null });
