import { Effect, Logger } from 'effect';
import type { MsgHdrs } from 'nats';
import { expect } from 'vitest';
import { deliverProjection } from '../../src/adapters/events/index.js';
import {
  ProjectCatalogue,
  type ProjectionChange,
  type ProjectionOutcome,
  ProjectionUnavailable,
} from '../../src/capabilities/projection/index.js';

type EventDeliveryOutcome = Effect.Success<ReturnType<typeof deliverProjection>>;

interface DeliveryOptions {
  readonly attempt?: number;
  readonly headers?: MsgHdrs;
}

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
