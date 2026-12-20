export {
  Materialization,
  type MaterializationAlert,
  type MaterializationConfiguration,
  MaterializationFailure,
  type MaterializationFailureReason,
  MaterializationStore,
  type MaterializationStorePort,
  type MaterializationWork,
  type PendingWrite,
  type Settlement,
  type TargetOutcome,
  type TargetReport,
} from './contract.js';
export { makeMaterializationLayer } from './implementation.js';
