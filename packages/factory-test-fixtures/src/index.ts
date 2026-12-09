import { fileURLToPath } from 'node:url';

export * from '@wallpaperdb/factory-capabilities/testing';
export { reuseGitAncestry } from './git-ancestry.js';
export { inProcessT3Reads } from './in-process-t3.js';
export { reuseLooseRemoteHeads } from './loose-remote-heads.js';
export { observedProtocol } from './observed-protocol.js';
export { persistentT3Reads } from './persistent-protocol.js';
export {
  fasterObservationIntervals,
  stopOwnedProcesses,
  stopProcess,
} from './processes.js';
export {
  projectStatusRequest,
  projectStatusResponse,
  readLooseHead,
  runProtocol,
} from './protocol.js';
export { protocol } from './setup.js';
export {
  capabilityTests,
  componentTests,
  drivenAdapterIntegrationTests,
  drivenAdapterUnitTests,
  drivingAdapterIntegrationTests,
  drivingAdapterUnitTests,
  functionalDetailTests,
  journeyTests,
  serviceCompositionTests,
  uiCompositionTests,
} from './tags.js';
export { websocketProtocol } from './websocket.js';

export const sqliteProcessPath = fileURLToPath(
  new URL(
    import.meta.url.endsWith('.ts') ? './sqlite-process.ts' : './sqlite-process.js',
    import.meta.url
  )
);
