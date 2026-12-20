export {
  type InapplicableReason,
  Materialization,
  type MaterializationAlert,
  type MaterializationConfiguration,
  MaterializationFailure,
  type MaterializationFailureReason,
  type MaterializationPort,
  MaterializationStore,
  type MaterializationStorePort,
  type MaterializationTarget,
  type MaterializationWork,
  type PendingWrite,
  type Settlement,
  type TargetOutcome,
  type TargetReport,
  type UnqualifiedReason,
} from './contract.js';
export { makeMaterializationLayer } from './implementation.js';
