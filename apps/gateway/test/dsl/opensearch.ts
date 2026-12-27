import {
  acquireScopedOpenSearch,
  applied,
  apply,
  LiveOpenSearchProtocol,
  searchSetupTimeout,
  unavailable,
  wallpaperMapping,
  withControlledSearch,
  withSearchEndpoint,
  withSearchServer,
  writeJsonResponse,
} from './protocols/opensearch-protocol.js';

export const openSearchDsl = {
  live: () => new LiveOpenSearchProtocol(),
  scoped: acquireScopedOpenSearch,
  setupTimeout: searchSetupTimeout,
  wallpaperMapping,
  withControlledEndpoint: withSearchEndpoint,
  withControlledAdapter: withControlledSearch,
  withSearchServer,
  apply,
  outcomes: { applied, unavailable },
  json: writeJsonResponse,
};
