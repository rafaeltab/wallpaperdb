import { Effect, Layer, type Scope } from 'effect';
import { Admission, type Quota } from '../../src/capabilities/admission/index.js';
import { AvailabilityProbe } from '../../src/capabilities/availability/index.js';
import type { Catalogue } from '../../src/capabilities/catalogue/index.js';
import type {
  ProjectionOutcome,
  ProjectionUnavailable,
  ProjectionWrite,
} from '../../src/capabilities/projection/index.js';
import type { Config } from '../../src/config.js';
import type { AssetUrls } from '../../src/graphql/index.js';
import type { HttpConfig } from '../../src/http/index.js';
import {
  configHelpers,
  EventDeliveryDsl,
  GraphqlGatewayDsl,
  gatewayEnvironment,
  HttpAvailabilityDsl,
  InProcessAdmissionDsl,
  ProjectionDsl,
} from './adapter-dsls.js';
import { CatalogueDomainDsl, ScopedCatalogueDsl } from './catalogue-dsl.js';
import {
  createHttpAvailabilityDriver,
  createInProcessAvailabilityDriver,
} from './drivers/availability-drivers.js';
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
import type { AvailabilityDriver } from './drivers/types.js';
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
  callBackfillHttp,
  createInProcessBackfill,
  defaultBackfillSourceToken,
  defaultOperatorToken,
  profilePagesOf,
} from './protocols/backfill-protocol.js';
import { ControlledBackfillStore } from './protocols/controlled-backfills.js';
import {
  defaultGatewayBackfillToken,
  defaultGatewayOperatorToken,
  GatewayStackProtocol,
} from './protocols/gateway-protocol.js';
import {
  closeGraphqlApps,
  graphqlDsl as graphqlProtocolFactory,
} from './protocols/graphql-protocol.js';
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
import {
  ControlledNatsProjection,
  NatsBrokerProtocol,
  startNatsBrokerProxy,
} from './protocols/nats-protocol.js';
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
import {
  createInMemoryTracer,
  resetOtelGlobals,
  runTelemetryPrivacyProbe,
  startOtlpCollector,
} from './protocols/otel-protocol.js';
import {
  EventDeliveryProtocol,
  InProcessProjectionProtocol,
} from './protocols/projection-protocol.js';
import { RedisQuotaClusterProtocol } from './protocols/redis-protocol.js';

export { gatewayEnvironment };

export const gatewayDsl = {
  /** Unified Catalogue & Projection domain DSL with swappable protocol drivers. */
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
      live: LiveOpenSearchProtocol = new LiveOpenSearchProtocol()
    ): CatalogueDomainDsl<OpenSearchCatalogueDriver> {
      return new CatalogueDomainDsl(new OpenSearchCatalogueDriver(live));
    },

    withOpenSearchScoped(): Effect.Effect<ScopedCatalogueDsl, never, Scope.Scope> {
      return Effect.map(
        acquireOpenSearchScopedDriver(),
        (driver) => new ScopedCatalogueDsl(driver)
      );
    },

    withRealStack(stack: GatewayStackProtocol): CatalogueDomainDsl<RealStackCatalogueDriver> {
      return new CatalogueDomainDsl(new RealStackCatalogueDriver(stack));
    },
  },

  /** Full real Gateway stack (NATS + OpenSearch + Fastify/GraphQL) for service composition tests. */
  backfillToken: defaultGatewayBackfillToken,
  operatorToken: defaultGatewayOperatorToken,
  withRealStack(options?: { app?: boolean; configOverrides?: Partial<Config> }) {
    return new GatewayStackProtocol(options);
  },

  /** GraphQL driving-adapter test harness (controlled or real catalogue). */
  graphql: {
    async controlled(asset: Partial<AssetUrls> = {}) {
      return new GraphqlGatewayDsl(await graphqlProtocolFactory.withControlledCatalogue(asset));
    },
    async withRealCatalogue(config?: HttpConfig) {
      return new GraphqlGatewayDsl(await graphqlProtocolFactory.withRealCatalogue(config));
    },
    closeAll: closeGraphqlApps,
  },

  /** Projection capability and NATS event-delivery translation harnesses. */
  projection: {
    inProcess(result?: ProjectionWrite | ProjectionUnavailable) {
      return new ProjectionDsl(new InProcessProjectionProtocol(result));
    },
    eventDelivery(
      options: { outcome?: ProjectionOutcome | ProjectionUnavailable; captureLogs?: boolean } = {}
    ) {
      return new EventDeliveryDsl(
        new EventDeliveryProtocol(options.outcome, options.captureLogs ?? false)
      );
    },
  },

  /** Availability capability, probe adapter, HTTP endpoints, and swappable drivers. */
  availability: {
    inProcess(options: ControlledProbeOptions = {}) {
      return createInProcessAvailability(options);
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
    overHttpDriver(ports: Partial<HttpTestServices> = {}): Promise<AvailabilityDriver> {
      return createHttpAvailabilityDriver(ports);
    },
  },

  /** Request admission capability, quota test doubles, and telemetry observers. */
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

  /** Backfill capability, store contract double, HTTP operator API, and owner fixtures. */
  backfills: {
    operator: backfillOperator,
    defaultOperatorToken,
    defaultSourceToken: defaultBackfillSourceToken,
    profilePagesOf,
    inProcess: createInProcessBackfill,
    controlledStore: (required: readonly string[] = ['profiles']) =>
      Effect.sync(() => new ControlledBackfillStore(required)),
    http: callBackfillHttp,
    ownerServer: () => new BackfillOwnerServerProtocol(),
    collections: backfillCollections,
  },

  /** OpenSearch driven adapter fixtures (live indices and controlled HTTP endpoints). */
  openSearch: {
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
  },

  /** HTTP security, server lifecycle, and runtime execution harnesses. */
  http: {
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
  },

  /** NATS broker and JetStream consumer harnesses. */
  nats: {
    broker: (options?: { defaultStreams?: boolean }) => new NatsBrokerProtocol(options),
    controlledProjection: () => new ControlledNatsProjection(),
    proxy: startNatsBrokerProxy,
  },

  /** Redis shared quota cluster harness. */
  redis: {
    cluster: () => new RedisQuotaClusterProtocol(),
  },

  /** OpenTelemetry collector, tracer, and privacy probe harnesses. */
  otel: {
    startCollector: startOtlpCollector,
    inMemoryTracer: createInMemoryTracer,
    runPrivacyProbe: runTelemetryPrivacyProbe,
    resetGlobals: resetOtelGlobals,
  },

  /** Gateway configuration loader harness. */
  config: configHelpers,
};
