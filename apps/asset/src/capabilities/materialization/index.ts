export {
  Materialization,
  type MaterializationAlert,
  type MaterializationConfiguration,
  MaterializationFailure,
  MaterializationStore,
  type MaterializationStorePort,
  type MaterializationWork,
  type PendingWrite,
  type Settlement,
  type TargetReport,
} from './contract.js';
export { makeMaterializationLayer } from './implementation.js';
