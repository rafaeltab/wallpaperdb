import { controlledBytes, controlledCandidateBytes } from './fixtures/controlled-bytes.js';
import { sourceBytesContract } from './contracts/source-bytes.js';
import { materializedBytesContract } from './contracts/materialized-bytes.js';
import { temporaryPictureBytesContract } from './contracts/temporary-picture-bytes.js';
sourceBytesContract(drivenAdapterUnitTests, async () => ({
  port: controlledBytes(),
  close: async () => {},
}));
temporaryPictureBytesContract(drivenAdapterUnitTests, async () => ({
  ...controlledCandidateBytes(),
  close: async () => {},
}));
import { controlledLifecycle } from './fixtures/controlled-lifecycle.js';
import { lifecycleStoreContract, ownerErasureContract } from './contracts/lifecycle-store.js';
for (const contract of [lifecycleStoreContract, ownerErasureContract])
  contract(drivenAdapterUnitTests, async () => ({
    ...controlledLifecycle(),
    close: async () => {},
  }));
import {
  controlledMaterializedBytes,
  controlledRenditionProcessor,
  controlledSources,
} from './fixtures/controlled-sources.js';
import { outputKeyContract } from './contracts/output-key.js';
import { renditionProcessorContract } from './contracts/rendition-processor.js';
import { sourceStoreContract, contractSourceState } from './contracts/source-store.js';
import { drivenAdapterUnitTests } from './helpers/tags.js';
sourceStoreContract(drivenAdapterUnitTests, async () => {
  let revision = 'revision-1';
  const sources = controlledSources(contractSourceState, () => revision);
  return {
    port: sources.port,
    records: sources.records,
    activate: async (next) => {
      revision = next;
    },
    close: async () => {},
  };
});
outputKeyContract(drivenAdapterUnitTests, async (use) => use(controlledRenditionProcessor()));
renditionProcessorContract(drivenAdapterUnitTests, async () => ({
  port: controlledRenditionProcessor(),
  sampleSource: {
    sourceId: 'source_contract_jpg',
    layout: 'asset-layout-1',
    facts: {
      model: 'sdr-jpeg',
      mimeType: 'image/jpeg',
      width: 640,
      height: 360,
      byteLength: 1024,
      digest: 'a'.repeat(64),
      hasAlpha: false,
      orientation: 1,
    },
  },
  sampleSupplementary: {
    range: 'sdr',
    gamut: 'srgb',
    depth: { kind: 'single', bits: 8 },
    alpha: 'opaque',
  },
  sampleAnimation: {
    sourceId: 'source_contract_animation',
    layout: 'asset-layout-1',
    facts: {
      model: 'animated-sdr-webp',
      mimeType: 'image/webp',
      width: 64,
      height: 48,
      byteLength: 1024,
      digest: 'b'.repeat(64),
      hasAlpha: false,
      orientation: 1,
      animation: { frames: 3, loop: 3, delaysMs: [100, 40, 60] },
    },
  },
  close: async () => {},
}));
materializedBytesContract(drivenAdapterUnitTests, async () => ({
  port: controlledMaterializedBytes(),
  close: async () => {},
}));
import { controlledExpiry } from './fixtures/controlled-expiry.js';
import { expiryContract } from './contracts/expiry.js';
expiryContract('records', drivenAdapterUnitTests, async () => ({
  ...controlledExpiry(),
  close: async () => {},
}));
