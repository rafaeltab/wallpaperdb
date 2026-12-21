import type { PendingWrite } from '../src/capabilities/materialization/index.js';
import { materializationStoreContract } from './contracts/materialization-store.js';
import { controlledMaterializationStore } from './fixtures/controlled-materialization.js';
import { capabilityTests } from './helpers/tags.js';

materializationStoreContract(capabilityTests, async () => {
  let skew = 0;
  let active = 'revision-a';
  const recorded = new Map<string, Map<string, PendingWrite>>();
  const store = controlledMaterializationStore({
    revision: () => active,
    now: () => Date.now() + skew,
    retireRecorded: (assetId, ids) =>
      ids.flatMap((id) => {
        const write = recorded.get(assetId)?.get(id);
        recorded.get(assetId)?.delete(id);
        return write ? [write] : [];
      }),
  });
  return {
    port: store.port,
    schedule: async (assetId) => store.schedule(assetId),
    recordOutput: async (assetId, write) => {
      const outputs = recorded.get(assetId) ?? new Map<string, PendingWrite>();
      outputs.set(write.materializedId, write);
      recorded.set(assetId, outputs);
    },
    expireLease: async () => {
      skew += 30001;
    },
    activate: async (revision) => {
      active = revision;
    },
    revision: 'revision-a',
    close: async () => undefined,
  };
});
