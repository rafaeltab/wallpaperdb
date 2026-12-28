import { Effect, Layer, type Scope } from 'effect';
import { Admission, type Quota } from '../../src/capabilities/admission/index.js';
import { AvailabilityProbe } from '../../src/capabilities/availability/index.js';
import type { Catalogue, Profile } from '../../src/capabilities/catalogue/index.js';
import type {
  ProjectionOutcome,
  ProjectionUnavailable,
  ProjectionWrite,
} from '../../src/capabilities/projection/index.js';
import type { Config } from '../../src/config.js';
import type { AssetUrls } from '../../src/graphql/index.js';
import type { HttpConfig } from '../../src/http/index.js';
import { createDatabase, sharedServerSetupTimeout } from '../shared-servers.js';
import {
  configHelpers,
  gatewayEnvironment,
  HttpAvailabilityDsl,
  InProcessAdmissionDsl,
  InProcessAvailabilityDsl,
} from './capability-dsls.js';
import { CatalogueDomainDsl, ScopedCatalogueDsl } from './catalogue-dsl.js';
import {
  createHttpAdmissionDriver,
  createInProcessAdmissionDriver,
  type SharedAdmissionDriverOptions,
} from './drivers/admission-drivers.js';
import {
  createHttpAvailabilityDriver,
  createInProcessAvailabilityDriver,
} from './drivers/availability-drivers.js';
import {
  type BackfillOperatorDriverOptions,
  createHttpBackfillOperatorDriver,
  createInProcessBackfillOperatorDriver,
} from './drivers/backfill-drivers.js';
import {
  createGraphqlCatalogueDriver,
  type GraphqlCatalogueDriver,
} from './drivers/graphql-catalogue-driver.js';
import {
  acquireInProcessScopedDriver,
  createInProcessCatalogueDriver,
  createInProcessCatalogueDriverEffect,
  type InProcessCatalogueDriver,
} from './drivers/in-process-catalogue-driver.js';
import {
  acquireOpenSearchScopedDriver,
  OpenSearchCatalogueDriver,
} from './drivers/opensearch-catalogue-driver.js';
import { RealStackCatalogueDriver } from './drivers/real-stack-catalogue-driver.js';
import type {
  AdmissionDriver,
  AvailabilityDriver,
  BackfillOperatorDriver,
} from './drivers/types.js';
import { defaultGatewayOperatorToken } from './gateway-instance-dsl.js';
import {
  expectAllWritesApplied,
  expectWriteApplied,
  expectWriteSucceeded,
  expectWriteUnavailable,
  expectWriteUnchanged,
} from './expectations.js';
import { GraphqlGatewayDsl } from './graphql-dsl.js';
import { LiveOpenSearchDsl } from './opensearch-dsl.js';
import { EventDeliveryDsl, ProjectionDsl } from './projection-dsl.js';
import {
  type AdmissionPolicy,
  ControllableQuota,
  createAdmissionLayer,
  defaultAdmissionPolicy,
  defaultFallbackPolicy,
  MetricObserverProtocol,
  type SharedQuotaMode,
  startAdmissionWithTelemetry,
  startQuotaUsageTelemetry,
  unavailableQuotaLayer,
} from './protocols/admission-protocol.js';
import {
  type CatalogueReadinessState,
  type ControlledProbeOptions,
  createDependencyProbeLayer,
  createHttpAvailabilityProtocol,
  createInProcessAvailability,
} from './protocols/availability-protocol.js';
import {
  BackfillOwnerServerProtocol,
  backfillCollections,
  backfillOperator,
  backfillReadFailure,
  callBackfillHttp,
  createInProcessBackfill,
  defaultBackfillSourceToken,
  defaultOperatorToken,
  profilePagesOf,
  readBackfillPage,
} from './protocols/backfill-protocol.js';
import { ControlledBackfillStore } from './protocols/controlled-backfills.js';
import {
  searchStartupFailure,
  tombstoneSweepFailure,
  wallpaperMapping,
  withBackfillRecords,
  withControlledSearch,
  withSearchEndpoint,
  json as writeJsonResponse,
} from './protocols/controlled-search.js';
import {
  createCursorAdapters,
  cursorsDsl,
  defaultCursorConfig,
  forgeSignedCursor,
  signedCursorAdapter,
} from './protocols/cursor-protocol.js';
import { GatewayStackProtocol } from './protocols/gateway-protocol.js';
import { closeGraphqlApps, graphqlHarness } from './protocols/graphql-protocol.js';
import type { HttpTestServices } from './protocols/http-fixture.js';
import { ControlledStartup, HeldCatalogue } from './protocols/http-lifecycle-protocol.js';
import {
  closeHttpApps,
  createHttpExecutionRuntime,
  createHttpSecurityProtocol,
  createMinimalHttpServicesLayer,
  ObservedCatalogue,
  startLiveHttpServer,
} from './protocols/http-protocol.js';
import {
  ControlledNatsProjection,
  NatsBrokerProtocol,
  projectOccurrences,
  startNatsBrokerProxy,
} from './protocols/nats-protocol.js';
import {
  flushOpenSearchIndex,
  type LiveOpenSearchProtocol,
} from './protocols/opensearch-protocol.js';
import {
  createInMemoryTracer,
  resetOtelGlobals,
  runTelemetryPrivacyProbe,
  startOtlpCollector,
  withTelemetry,
} from './protocols/otel-protocol.js';
import { RedisQuotaClusterProtocol } from './protocols/redis-protocol.js';
import {
  apply,
  createControlledSearchFixture,
  withSearchServer,
} from './protocols/search-server.js';

export { gatewayEnvironment };

export const gatewayDsl = {
  catalogue: {
    async inProcess(): Promise<CatalogueDomainDsl<InProcessCatalogueDriver>> {
      return new CatalogueDomainDsl(await createInProcessCatalogueDriver());
    },

    inProcessEffect(): Effect.Effect<CatalogueDomainDsl<InProcessCatalogueDriver>> {
      return Effect.map(
        createInProcessCatalogueDriverEffect(),
        (driver) => new CatalogueDomainDsl(driver)
      );
    },

    inProcessScoped(): Effect.Effect<ScopedCatalogueDsl, never, Scope.Scope> {
      return Effect.map(acquireInProcessScopedDriver(), (driver) => new ScopedCatalogueDsl(driver));
    },

    async overGraphql(
      asset: Partial<AssetUrls> = {}
    ): Promise<CatalogueDomainDsl<GraphqlCatalogueDriver>> {
      return new CatalogueDomainDsl(await createGraphqlCatalogueDriver(asset));
    },

    withOpenSearch(
      live: LiveOpenSearchProtocol = new LiveOpenSearchDsl()
    ): CatalogueDomainDsl<OpenSearchCatalogueDriver> {
      return new CatalogueDomainDsl(new OpenSearchCatalogueDriver(live));
    },

    /** Every use starts with an empty store, so nothing else may use it at the same time. */
    withEmptiedOpenSearch(live: LiveOpenSearchProtocol): Effect.Effect<ScopedCatalogueDsl> {
      return Effect.map(
        acquireOpenSearchScopedDriver(live),
        (driver) => new ScopedCatalogueDsl(driver)
      );
    },

    withRealStack(stack: GatewayStackProtocol): CatalogueDomainDsl<RealStackCatalogueDriver> {
      return new CatalogueDomainDsl(new RealStackCatalogueDriver(stack));
    },
  },

  backfillToken: defaultBackfillSourceToken,
  operatorToken: defaultGatewayOperatorToken,
  /** An owning service's own database. */
  createDatabase,
  withRealStack(options?: { app?: boolean; configOverrides?: Partial<Config> }) {
    return new GatewayStackProtocol(options);
  },

  graphql: {
    async controlled(asset: Partial<AssetUrls> = {}) {
      return new GraphqlGatewayDsl(await graphqlHarness.withControlledCatalogue(asset));
    },
    async withRealCatalogue(config?: HttpConfig) {
      return new GraphqlGatewayDsl(await graphqlHarness.withRealCatalogue(config));
    },
    closeAll: closeGraphqlApps,
  },

  projection: {
    inProcess(result?: ProjectionWrite | ProjectionUnavailable) {
      return new ProjectionDsl(result);
    },
    eventDelivery(
      options: { outcome?: ProjectionOutcome | ProjectionUnavailable; captureLogs?: boolean } = {}
    ) {
      return new EventDeliveryDsl(options.outcome, options.captureLogs);
    },
  },

  availability: {
    inProcess(options: ControlledProbeOptions = {}) {
      return Effect.map(
        createInProcessAvailability(options),
        (availability) => new InProcessAvailabilityDsl(availability)
      );
    },
    inProcessDriver(options: ControlledProbeOptions = {}): AvailabilityDriver {
      return createInProcessAvailabilityDriver(options);
    },
    inspectDependencies(
      checks: Parameters<typeof createDependencyProbeLayer>[0],
      catalogue?: () => Effect.Effect<CatalogueReadinessState>
    ) {
      return AvailabilityProbe.use((probe) => probe.inspect()).pipe(
        Effect.provide(createDependencyProbeLayer(checks, catalogue))
      );
    },
    dependencyProbeLayer: createDependencyProbeLayer,
    async overHttp(ports: Partial<HttpTestServices> = {}) {
      return new HttpAvailabilityDsl(await createHttpAvailabilityProtocol(ports));
    },
    overHttpDriver(options: ControlledProbeOptions = {}): Promise<AvailabilityDriver> {
      return createHttpAvailabilityDriver(options);
    },
  },

  admission: {
    defaultFallback: defaultFallbackPolicy,
    defaultPolicy: defaultAdmissionPolicy,
    unavailableQuota: unavailableQuotaLayer,
    controllableQuota(initialMode: SharedQuotaMode = 'available') {
      return new ControllableQuota(initialMode);
    },
    layer: createAdmissionLayer,
    inProcess(
      policy: AdmissionPolicy = defaultAdmissionPolicy,
      options: { quota?: Layer.Layer<Quota>; recordTelemetry?: boolean } = {}
    ) {
      const built = createAdmissionLayer(policy, options);
      return Admission.pipe(
        Effect.provide(built.layer),
        Effect.map((admission) => new InProcessAdmissionDsl(admission, built.events))
      );
    },
    inProcessDriver(options: SharedAdmissionDriverOptions = {}): Promise<AdmissionDriver> {
      return createInProcessAdmissionDriver(options);
    },
    overHttpDriver(options: SharedAdmissionDriverOptions = {}): Promise<AdmissionDriver> {
      return createHttpAdmissionDriver(options);
    },
    freshReplica(
      built: ReturnType<typeof createAdmissionLayer>
    ): Effect.Effect<InProcessAdmissionDsl> {
      return Admission.pipe(
        Effect.provide(Layer.fresh(built.layer)),
        Effect.map((admission) => new InProcessAdmissionDsl(admission, built.events))
      );
    },
    observeMetrics() {
      return new MetricObserverProtocol();
    },
    startWithTelemetry: startAdmissionWithTelemetry,
    startUsageTelemetry: startQuotaUsageTelemetry,
  },

  backfills: {
    operator: backfillOperator,
    defaultOperatorToken,
    defaultSourceToken: defaultBackfillSourceToken,
    profilePagesOf,
    inProcess: createInProcessBackfill,
    inProcessOperatorDriver(
      options: BackfillOperatorDriverOptions = {}
    ): Promise<BackfillOperatorDriver> {
      return createInProcessBackfillOperatorDriver(options);
    },
    overHttpOperatorDriver(
      options: BackfillOperatorDriverOptions = {}
    ): Promise<BackfillOperatorDriver> {
      return createHttpBackfillOperatorDriver(options);
    },
    controlledStore: (required: readonly string[] = ['profiles']) =>
      Effect.sync(() => new ControlledBackfillStore(required)),
    http: callBackfillHttp,
    ownerServer: () => new BackfillOwnerServerProtocol(),
    readPage: readBackfillPage,
    readFailure: backfillReadFailure,
    collections: backfillCollections,
  },

  cursors: {
    ...cursorsDsl,
    defaultConfig: defaultCursorConfig,
    forgeSigned: forgeSignedCursor,
    adapters: createCursorAdapters,
    signedAdapter: signedCursorAdapter,
  },

  openSearch: {
    live: () => new LiveOpenSearchDsl(),
    /** The production adapter and the same DSL, on a search server that needs no Docker. */
    controlled: () => new LiveOpenSearchDsl(createControlledSearchFixture()),
    flushIndex: flushOpenSearchIndex,
    setupTimeout: sharedServerSetupTimeout,
    wallpaperMapping,
    withControlledEndpoint: withSearchEndpoint,
    withControlledAdapter: withControlledSearch,
    startupFailure: searchStartupFailure,
    withBackfillRecords,
    tombstoneSweepFailure,
    withSearchServer,
    apply,
    expectApplied: expectWriteApplied,
    expectAllApplied: expectAllWritesApplied,
    expectUnchanged: expectWriteUnchanged,
    expectUnavailable: expectWriteUnavailable,
    expectSucceeded: expectWriteSucceeded,
    json: writeJsonResponse,
  },

  http: {
    observedCatalogue: () => new ObservedCatalogue(),
    heldCatalogue: (profile?: Profile) => new HeldCatalogue(profile),
    controlledStartup: () => new ControlledStartup(),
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
  },

  nats: {
    broker: (options?: { defaultStreams?: boolean }) => new NatsBrokerProtocol(options),
    controlledProjection: () => new ControlledNatsProjection(),
    projectOccurrences,
    proxy: startNatsBrokerProxy,
  },

  redis: {
    cluster: () => new RedisQuotaClusterProtocol(),
  },

  otel: {
    startCollector: startOtlpCollector,
    withTelemetry,
    inMemoryTracer: createInMemoryTracer,
    runPrivacyProbe: runTelemetryPrivacyProbe,
    resetGlobals: resetOtelGlobals,
  },

  config: configHelpers,
};
