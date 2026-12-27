import type { MsgHdrs } from 'nats';
import { expect } from 'vitest';
import type {
  ProjectionChange,
  ProjectionOutcome,
  ProjectionUnavailable,
  ProjectionWrite,
} from '../../src/capabilities/projection/index.js';
import {
  acquireControlledProfileTombstones,
  acquireControlledWallpaperTombstones,
  type EventDeliveryOutcome,
  EventDeliveryProtocol,
  InProcessProjectionProtocol,
  type ProjectionResult,
} from './protocols/projection-protocol.js';

class ProjectionDsl {
  constructor(readonly driver: InProcessProjectionProtocol) {}

  record(change: ProjectionChange) {
    return this.driver.record(change);
  }

  get recordedChanges() {
    return this.driver.recordedChanges;
  }

  expectCompleted(result: ProjectionResult) {
    expect(result).toEqual({ _tag: 'Ok', outcome: { _tag: 'Completed' } });
  }

  expectIgnored(result: ProjectionResult) {
    expect(result).toEqual({ _tag: 'Ok', outcome: { _tag: 'Ignored' } });
  }

  expectRejected(result: ProjectionResult, reason: string) {
    expect(result).toEqual({ _tag: 'Ok', outcome: { _tag: 'Rejected', reason } });
  }

  expectUnavailable(result: ProjectionResult, expectedError?: ProjectionUnavailable) {
    expect(result._tag).toBe('Unavailable');
    if (result._tag === 'Unavailable' && expectedError !== undefined) {
      expect(result.error).toBe(expectedError);
    }
  }

  expectNoChanges() {
    expect(this.driver.recordedChanges).toEqual([]);
  }
}

class EventDeliveryDsl {
  constructor(readonly driver: EventDeliveryProtocol) {}

  get projectedChanges() {
    return this.driver.changes;
  }

  get loggedLines() {
    return this.driver.logs;
  }

  deliver(subject: string, event: unknown, options?: { attempt?: number; headers?: MsgHdrs }) {
    return this.driver.deliverJson(subject, event, options);
  }

  deliverText(subject: string, text: string, options?: { attempt?: number; headers?: MsgHdrs }) {
    return this.driver.deliverText(subject, text, options);
  }

  deliverBytes(
    subject: string,
    payload: Uint8Array,
    options?: { attempt?: number; headers?: MsgHdrs }
  ) {
    return this.driver.deliverBytes(subject, payload, options);
  }

  expectCompleted(decision: EventDeliveryOutcome) {
    expect(decision).toEqual({ _tag: 'Completed' });
  }

  expectInvalid(decision: EventDeliveryOutcome) {
    expect(decision).toEqual({ _tag: 'Invalid' });
  }

  expectDecision(decision: EventDeliveryOutcome, expected: EventDeliveryOutcome) {
    expect(decision).toEqual(expected);
  }

  expectNoChanges() {
    expect(this.driver.changes).toEqual([]);
  }
}

export const projectionDsl = {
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
  controlledProfileTombstones: acquireControlledProfileTombstones,
  controlledWallpaperTombstones: acquireControlledWallpaperTombstones,
};
