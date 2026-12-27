import type { Catalogue } from '../../src/capabilities/catalogue/index.js';
import type { HttpConfig } from '../../src/http/index.js';
import type { HttpTestServices } from './protocols/http-fixture.js';
import {
  closeHttpApps,
  createControlledProfileCatalogue,
  createHttpExecutionRuntime,
  createHttpSecurityProtocol,
  createMinimalHttpServicesLayer,
  ObservedCatalogue,
  startLiveHttpServer,
} from './protocols/http-protocol.js';

export const httpDsl = {
  observedCatalogue: () => new ObservedCatalogue(),
  controlledProfileCatalogue: createControlledProfileCatalogue,
  security(overrides: Partial<HttpConfig> = {}, ports: Partial<HttpTestServices> = {}) {
    return createHttpSecurityProtocol(overrides, ports);
  },
  liveServer(
    catalogue: Catalogue,
    options: { shutdownTimeoutMs?: number; config?: Partial<HttpConfig> } = {}
  ) {
    return startLiveHttpServer(catalogue, options);
  },
  minimalServices: createMinimalHttpServicesLayer,
  executionRuntime: createHttpExecutionRuntime,
  closeAll: closeHttpApps,
};
