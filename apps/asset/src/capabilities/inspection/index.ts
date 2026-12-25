export {
  Inspection,
  InspectionFailure,
  InspectionStore,
  SupplementaryInspector,
  type CapabilitySnapshot,
  type DefaultMetadata,
  type InspectedAsset,
  type InspectionAlert,
  type InspectionOutcome,
  type InspectionPort,
  type InspectionStorePort,
  type InspectionWork,
  type MetadataOutcome,
  type SourceInspection,
  type SupplementaryFacts,
} from './contract.js';
export { inspectionLayer, makeInspectionLayer } from './implementation.js';
export { compareRowLimits, describeCapabilities, limitsKey } from './snapshot.js';
