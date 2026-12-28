import { Effect } from 'effect';
import { expect } from 'vitest';
import type { Availability } from '../../src/capabilities/availability/index.js';
import type {
  AdmissionDriver,
  AvailabilityDriver,
  AvailabilityHealthSnapshot,
  AvailabilityReadySnapshot,
  BackfillOperatorDriver,
  BackfillOperatorStatus,
} from './drivers/types.js';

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

export function wrapInProcessAvailability(
  effect: Effect.Effect<Availability>
): Effect.Effect<InProcessAvailabilityDsl> {
  return Effect.map(effect, (availability) => new InProcessAvailabilityDsl(availability));
}
