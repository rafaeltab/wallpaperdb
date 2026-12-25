import { initialSourcePolicies } from '../../src/capabilities/sources/index.js';
import { Effect } from 'effect';
import { activateLifecycle } from '../../src/adapters/lifecycle/index.js';
import { parseAuthority } from '../../src/authority.js';
export const authorityFixture = () => ({
  revision: 'test-1',
  operatorNotification: {
    url: 'http://asset-operator-inbox:3012/events',
    token: 'operator-inbox-token',
    revision: '1',
  },
  broker: {
    maxAckPending: 32,
    streams: {
      ASSET_COMMANDS: { maxBytes: 1048576, maxMessages: 10000 },
      ASSET_RESULTS: { maxBytes: 1048576, maxMessages: 10000 },
      ASSET_QUARANTINE: { maxBytes: 1048576, maxMessages: 10000 },
      ASSET_OPERATIONS: { maxBytes: 1048576, maxMessages: 10000 },
    },
    service: { user: 'asset-service', password: 'service-secret', revision: '1' },
    operator: { user: 'asset-operator', password: 'operator-secret', revision: '1' },
  },
  contributorErasure: {
    operator: { user: 'erasure-operator', password: 'erasure-operator-secret', revision: '1' },
    user: { user: 'erasure-user', password: 'erasure-user-secret', revision: '1' },
    wallpaper: { user: 'erasure-wallpaper', password: 'erasure-wallpaper-secret', revision: '1' },
  },
  erasureLedger: {
    operator: { user: 'ledger-operator', password: 'ledger-operator-secret', revision: '1' },
    user: { user: 'ledger-user', password: 'ledger-user-secret', revision: '1' },
  },
  applications: {
    wallpaper: {
      ownerNamespace: 'clerk-test',
      allowedOperations: ['create'],
      allowedTypes: ['wallpaper'],
      credentials: [{ user: 'wallpaper-1', password: 'wallpaper-secret', revision: '1' }],
    },
    user: {
      ownerNamespace: 'clerk-test',
      allowedOperations: ['create'],
      allowedTypes: ['picture'],
      credentials: [{ user: 'user-1', password: 'user-secret', revision: '1' }],
    },
  },
  identityProviders: {
    clerk: {
      adapter: 'clerk',
      ownerNamespace: 'clerk-test',
      issuer: 'https://example.clerk.accounts.dev',
      jwksUrl: 'https://example.clerk.accounts.dev/.well-known/jwks.json',
      tokenProfile: 'session',
      authorizedParties: ['http://localhost:8000'],
      audience: [],
    },
  },
  assetTypes: structuredClone(initialSourcePolicies),
  delivery: { maxAttempts: 3, retryDelayMs: 100, pollMs: 20, shutdownTimeoutMs: 1000 },
});
/** An activation of the fixture's materialization under an arbitrary configuration identity. */
export const activation = (identity: string) => ({
  identity,
  materialization: parseAuthority(authorityFixture()).materialization,
});
/** Activates the fixture's materialization under an arbitrary configuration identity. */
export const activateAs = (database: { getConnectionUri(): string }, identity: string) =>
  Effect.runPromise(activateLifecycle(database.getConnectionUri(), activation(identity)));
