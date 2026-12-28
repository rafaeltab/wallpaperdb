import { Effect, Layer, Logger } from 'effect';
import type { MsgHdrs } from 'nats';
import { expect } from 'vitest';
import { deliverProjection } from '../../src/adapters/events/index.js';
import {
  ProjectCatalogue,
  type ProjectionChange,
  type ProjectionOutcome,
  ProjectionStore,
  ProjectionUnavailable,
  type ProjectionWrite,
  projectionLayer,
} from '../../src/capabilities/projection/index.js';
import { captureProjection, type ProjectionResult } from './protocols/catalogue-protocol.js';

/** Runs the projection capability against a store that answers every write the same way. */
export class ProjectionDsl {
  readonly recordedChanges: ProjectionChange[] = [];
  private readonly layer: Layer.Layer<ProjectCatalogue>;

  constructor(result: ProjectionWrite | ProjectionUnavailable = { _tag: 'Applied' }) {
    const store: ProjectionStore = {
      apply: (change) =>
        Effect.suspend(() => {
          if (result._tag === 'ProjectionUnavailable') return Effect.fail(result);
          this.recordedChanges.push(change);
          return Effect.succeed(result);
        }),
    };
    this.layer = projectionLayer.pipe(Layer.provide(Layer.succeed(ProjectionStore, store)));
  }

  record(change: ProjectionChange): Promise<ProjectionResult> {
    return captureProjection(
      ProjectCatalogue.use((projection) => projection.record(change)).pipe(
        Effect.provide(this.layer)
      )
    );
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
    expect(this.recordedChanges).toEqual([]);
  }
}

type EventDeliveryOutcome = Effect.Success<ReturnType<typeof deliverProjection>>;

interface DeliveryOptions {
  readonly attempt?: number;
  readonly headers?: MsgHdrs;
}

/** Delivers owner events to the event adapter, with the projection answering `outcome`. */
export class EventDeliveryDsl {
  readonly projectedChanges: ProjectionChange[] = [];
  readonly loggedLines: string[] = [];

  constructor(
    private readonly outcome: ProjectionOutcome | ProjectionUnavailable = { _tag: 'Completed' },
    private readonly captureLogs = false
  ) {}

  deliver(subject: string, event: unknown, options?: DeliveryOptions) {
    return this.deliverText(subject, JSON.stringify(event), options);
  }

  deliverText(subject: string, text: string, options?: DeliveryOptions) {
    return this.deliverBytes(subject, new TextEncoder().encode(text), options);
  }

  deliverBytes(
    subject: string,
    payload: Uint8Array,
    options: DeliveryOptions = {}
  ): Promise<EventDeliveryOutcome> {
    const project: ProjectCatalogue = {
      record: (change) =>
        Effect.suspend(() => {
          this.projectedChanges.push(change);
          return this.outcome instanceof ProjectionUnavailable
            ? Effect.fail(this.outcome)
            : Effect.succeed(this.outcome);
        }),
    };
    const delivery: Effect.Effect<EventDeliveryOutcome> = deliverProjection({
      subject,
      payload,
      attempt: options.attempt ?? 1,
      headers: options.headers,
    }).pipe(Effect.provideService(ProjectCatalogue, project));
    return Effect.runPromise(
      this.captureLogs
        ? delivery.pipe(
            Effect.provide(
              Logger.layer([
                Logger.map(Logger.formatJson, (line) => void this.loggedLines.push(line)),
              ])
            )
          )
        : delivery
    );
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
    expect(this.projectedChanges).toEqual([]);
  }
}
