import { ConfigProvider, Effect } from 'effect';
import { expect } from 'vitest';
import type { Admission } from '../../src/capabilities/admission/index.js';
import type { Availability } from '../../src/capabilities/availability/index.js';
import { gatewayConfig, loadConfig } from '../../src/config.js';
import type {
  AdmissionDriver,
  AvailabilityDriver,
  AvailabilityHealthSnapshot,
  AvailabilityReadySnapshot,
  BackfillOperatorDriver,
  BackfillOperatorStatus,
} from './drivers/types.js';
import { expectMatch, type MatchOptions } from './expectations.js';
import type { createAdmissionLayer } from './protocols/admission-protocol.js';
import type {
  HttpAvailabilityProtocol,
  HttpAvailabilityResponse,
} from './protocols/availability-protocol.js';

export type DependencyChecks = Readonly<Record<string, boolean>>;
type HealthLike = AvailabilityHealthSnapshot | Effect.Success<ReturnType<Availability['health']>>;

function assertHealthSnapshot(
  snapshot: HealthLike,
  status: AvailabilityHealthSnapshot['status'],
  expected?: {
    readonly checks?: DependencyChecks;
    readonly timestamp?: string;
    readonly totalDurationMs?: number;
    readonly exact?: boolean;
  }
) {
  if (expected?.exact) {
    const exactBody: Record<string, unknown> = {
      status,
      checks: expected.checks ?? {},
      ...(expected.timestamp !== undefined ? { timestamp: expected.timestamp } : {}),
      ...(expected.totalDurationMs !== undefined
        ? { totalDurationMs: expected.totalDurationMs }
        : {}),
    };
    expect(snapshot).toEqual(exactBody);
    return;
  }
  expect(snapshot).toMatchObject({
    status,
    ...(expected?.checks !== undefined ? { checks: expected.checks } : {}),
    ...(expected?.timestamp !== undefined ? { timestamp: expected.timestamp } : {}),
    ...(expected?.totalDurationMs !== undefined
      ? { totalDurationMs: expected.totalDurationMs }
      : {}),
  });
}

function assertReadySnapshot(
  snapshot: AvailabilityReadySnapshot,
  ready: boolean,
  expected?: {
    readonly reason?: string;
    readonly timestamp?: string;
    readonly exact?: boolean;
  }
) {
  if (expected?.exact) {
    expect(snapshot).toEqual({
      ready,
      ...(expected.reason !== undefined ? { reason: expected.reason } : {}),
      ...(expected.timestamp !== undefined ? { timestamp: expected.timestamp } : {}),
    });
    return;
  }
  expect(snapshot).toMatchObject({
    ready,
    ...(expected?.reason !== undefined ? { reason: expected.reason } : {}),
    ...(expected?.timestamp !== undefined ? { timestamp: expected.timestamp } : {}),
  });
}

export class InProcessAvailabilityDsl {
  constructor(private readonly availability: Availability) {}

  health(isShuttingDown: boolean) {
    return this.availability.health(isShuttingDown);
  }

  ready(isShuttingDown: boolean, isInitialized: boolean) {
    return this.availability.ready(isShuttingDown, isInitialized);
  }

  expectHealthy(snapshot: HealthLike, expected?: Parameters<typeof assertHealthSnapshot>[2]) {
    assertHealthSnapshot(snapshot, 'healthy', expected);
  }

  expectDegraded(snapshot: HealthLike, expected?: Parameters<typeof assertHealthSnapshot>[2]) {
    assertHealthSnapshot(snapshot, 'degraded', expected);
  }

  expectUnhealthy(snapshot: HealthLike, expected?: Parameters<typeof assertHealthSnapshot>[2]) {
    assertHealthSnapshot(snapshot, 'unhealthy', expected);
  }

  expectShuttingDown(snapshot: HealthLike, expected?: Parameters<typeof assertHealthSnapshot>[2]) {
    assertHealthSnapshot(snapshot, 'shutting_down', { checks: {}, ...expected });
  }

  expectReady(
    snapshot: AvailabilityReadySnapshot,
    expected?: Parameters<typeof assertReadySnapshot>[2]
  ) {
    assertReadySnapshot(snapshot, true, expected);
  }

  expectNotReady(
    snapshot: AvailabilityReadySnapshot,
    reason: string,
    expected?: Omit<NonNullable<Parameters<typeof assertReadySnapshot>[2]>, 'reason'>
  ) {
    assertReadySnapshot(snapshot, false, { reason, ...expected });
  }
}

export class AdmissionDriverDsl {
  constructor(readonly driver: AdmissionDriver) {}

  async expectValidAllowed(visitor: string) {
    expect(await this.driver.admitValid(visitor)).toBe('Allowed');
  }

  async expectValidRateLimited(visitor: string) {
    expect(await this.driver.admitValid(visitor)).toBe('Limited');
  }

  async expectInvalidAllowed(visitor: string) {
    expect(await this.driver.admitInvalid(visitor)).toBe('Allowed');
  }

  async expectInvalidRateLimited(visitor: string) {
    expect(await this.driver.admitInvalid(visitor)).toBe('Limited');
  }

  close() {
    return this.driver.close();
  }
}

export class AvailabilityDriverDsl {
  constructor(readonly driver: AvailabilityDriver) {}

  markInitialized() {
    this.driver.markInitialized();
  }

  beginShutdown() {
    this.driver.beginShutdown();
  }

  async expectHealthStatus(
    status: AvailabilityHealthSnapshot['status'],
    checks?: DependencyChecks
  ) {
    assertHealthSnapshot(await this.driver.checkHealth(), status, { checks });
  }

  async expectHealthy(checks?: DependencyChecks) {
    await this.expectHealthStatus('healthy', checks);
  }

  async expectShuttingDown() {
    assertHealthSnapshot(await this.driver.checkHealth(), 'shutting_down', { checks: {} });
  }

  async expectReady() {
    assertReadySnapshot(await this.driver.checkReady(), true);
  }

  async expectNotReady(reason: string) {
    assertReadySnapshot(await this.driver.checkReady(), false, { reason });
  }

  close() {
    return this.driver.close();
  }
}

export class BackfillOperatorDriverDsl {
  constructor(readonly driver: BackfillOperatorDriver) {}

  async expectStatus(expected: BackfillOperatorStatus) {
    expect(await this.driver.status()).toEqual(expected);
  }

  async expectStarted(source: string) {
    expect(await this.driver.start(source)).toBe('Started');
  }

  async expectAlreadyRunning(source: string) {
    expect(await this.driver.start(source)).toBe('AlreadyRunning');
  }

  async expectUnknownSource(source: string) {
    expect(await this.driver.start(source)).toBe('UnknownSource');
  }

  close() {
    return this.driver.close();
  }
}

export class HttpAvailabilityDsl {
  constructor(readonly driver: HttpAvailabilityProtocol) {}

  health() {
    return this.driver.get('/health');
  }

  ready() {
    return this.driver.get('/ready');
  }

  openApiDocument() {
    return this.driver.get('/documentation/json');
  }

  getPath(url: string) {
    return this.driver.get(url);
  }

  markInitialized() {
    this.driver.markInitialized(true);
  }

  beginShutdown() {
    this.driver.beginShutdown(true);
  }

  expectHealthy(response: HttpAvailabilityResponse, checks?: Record<string, boolean>) {
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      status: 'healthy',
      ...(checks !== undefined ? { checks } : {}),
    });
  }

  expectReady(response: HttpAvailabilityResponse) {
    expect(response.status).toBe(200);
    expect(response.body.ready).toBe(true);
  }

  expectProblemDetails(
    response: HttpAvailabilityResponse,
    status: number,
    fields: Record<string, unknown>
  ) {
    expect(response.status).toBe(status);
    expect(response.contentType).toContain('application/problem+json');
    expect(response.body).toMatchObject({ status, ...fields });
  }

  close() {
    return this.driver.close();
  }
}

export type AdmissionDecisionOutcome = Effect.Success<ReturnType<Admission['admit']>>;

export class InProcessAdmissionDsl {
  constructor(
    readonly admission: Admission,
    readonly events: ReturnType<typeof createAdmissionLayer>['events']
  ) {}

  charge(visitor: string, cost: number) {
    return this.admission.admit(visitor, { _tag: 'Valid', cost });
  }

  rejectInspection(visitor: string) {
    return this.admission.admit(visitor, { _tag: 'Rejected' });
  }

  expectAllowed(
    decision: AdmissionDecisionOutcome,
    expected?: { readonly remaining?: number; readonly reset?: number; readonly limit?: number },
    options?: MatchOptions
  ) {
    expectMatch(decision, { _tag: 'Allowed', ...expected }, options);
  }

  expectRateLimited(
    decision: AdmissionDecisionOutcome,
    expected?: { readonly retryAfter?: number; readonly limit?: number },
    options?: MatchOptions
  ) {
    expectMatch(decision, { _tag: 'Limited', ...expected }, options);
  }

  expectSaturated(decision: AdmissionDecisionOutcome) {
    expect(decision).toEqual({ _tag: 'Saturated' });
  }
}

/** Every setting without a default, with addresses that answer nothing. */
export const gatewayEnvironment = {
  OPENSEARCH_URL: 'http://127.0.0.1:9200',
  NATS_URL: 'nats://127.0.0.1:4222',
  ASSET_SERVICE_URL: 'http://127.0.0.1:3003',
  USER_SERVICE_URL: 'http://127.0.0.1:3009',
  WALLPAPER_SERVICE_URL: 'http://127.0.0.1:3010',
  COLOR_EXTRACTOR_SERVICE_URL: 'http://127.0.0.1:3007',
  ASSET_PRIVATE_URL: 'http://127.0.0.1:3013',
  CURSOR_SECRET: 'test-secret-000000000000000000000000',
};

const baseEnvironment = { ...gatewayEnvironment, REDIS_ENABLED: 'false' };

export const configHelpers = {
  gatewayEnvironment,
  baseEnvironment,

  load(overrides: Record<string, string | undefined> = {}) {
    return loadConfig({ ...baseEnvironment, ...overrides });
  },

  loadFailure(
    overrides: Record<string, string | undefined>,
    options: { preserveEmptyStrings?: boolean } = {}
  ) {
    return Effect.runPromise(
      gatewayConfig.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ ...baseEnvironment, ...overrides }, options)
        ),
        Effect.flip
      )
    );
  },

  loadFromFailingProvider(message: string) {
    const provider = ConfigProvider.make(() =>
      Effect.fail(new ConfigProvider.SourceError({ message }))
    );
    return Effect.runPromise(
      gatewayConfig.pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, provider),
        Effect.flip
      )
    );
  },
};
