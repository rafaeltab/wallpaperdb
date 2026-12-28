import { Effect, Layer, Logger } from 'effect';
import type { MsgHdrs } from 'nats';
import { deliverProjection } from '../../../src/adapters/events/index.js';
import {
  ProjectCatalogue,
  type ProjectionChange,
  type ProjectionOutcome,
  ProjectionStore,
  ProjectionUnavailable,
  type ProjectionWrite,
  projectionLayer,
} from '../../../src/capabilities/projection/index.js';

export type EventDeliveryOutcome = Effect.Success<ReturnType<typeof deliverProjection>>;

export type ProjectionResult =
  | { readonly _tag: 'Ok'; readonly outcome: ProjectionOutcome }
  | { readonly _tag: 'Unavailable'; readonly error: ProjectionUnavailable };

export function captureProjection(
  effect: Effect.Effect<ProjectionOutcome, ProjectionUnavailable>
): Promise<ProjectionResult> {
  return Effect.runPromise(
    effect.pipe(
      Effect.map((outcome): ProjectionResult => ({ _tag: 'Ok', outcome })),
      Effect.catchTag('ProjectionUnavailable', (error) =>
        Effect.succeed<ProjectionResult>({ _tag: 'Unavailable', error })
      )
    )
  );
}

class ControlledProjectionStore implements ProjectionStore {
  readonly changes: ProjectionChange[] = [];

  constructor(
    private readonly result: ProjectionWrite | ProjectionUnavailable = { _tag: 'Applied' }
  ) {}

  apply = Effect.fn('test.projection.apply')(function* (
    this: ControlledProjectionStore,
    change: ProjectionChange
  ) {
    if (this.result._tag === 'ProjectionUnavailable') return yield* this.result;
    this.changes.push(change);
    return this.result;
  });
}

export class InProcessProjectionProtocol {
  private readonly store: ControlledProjectionStore;
  private readonly layer: Layer.Layer<ProjectCatalogue>;

  constructor(result: ProjectionWrite | ProjectionUnavailable = { _tag: 'Applied' }) {
    this.store = new ControlledProjectionStore(result);
    this.layer = projectionLayer.pipe(Layer.provide(Layer.succeed(ProjectionStore, this.store)));
  }

  get recordedChanges(): readonly ProjectionChange[] {
    return this.store.changes;
  }

  record(change: ProjectionChange): Promise<ProjectionResult> {
    return captureProjection(
      ProjectCatalogue.use((projection) => projection.record(change)).pipe(
        Effect.provide(this.layer)
      )
    );
  }
}

export class EventDeliveryProtocol {
  readonly changes: ProjectionChange[] = [];
  readonly logs: string[] = [];

  constructor(
    private readonly outcome: ProjectionOutcome | ProjectionUnavailable = { _tag: 'Completed' },
    private readonly captureLogs = false
  ) {}

  deliverJson(
    subject: string,
    payload: unknown,
    options: { attempt?: number; headers?: MsgHdrs } = {}
  ): Promise<EventDeliveryOutcome> {
    return this.deliverBytes(subject, new TextEncoder().encode(JSON.stringify(payload)), options);
  }

  deliverText(
    subject: string,
    text: string,
    options: { attempt?: number; headers?: MsgHdrs } = {}
  ): Promise<EventDeliveryOutcome> {
    return this.deliverBytes(subject, new TextEncoder().encode(text), options);
  }

  deliverBytes(
    subject: string,
    payload: Uint8Array,
    options: { attempt?: number; headers?: MsgHdrs } = {}
  ): Promise<EventDeliveryOutcome> {
    const project: ProjectCatalogue = {
      record: (change) =>
        Effect.suspend(() => {
          this.changes.push(change);
          return this.outcome instanceof ProjectionUnavailable
            ? Effect.fail(this.outcome)
            : Effect.succeed(this.outcome);
        }),
    };
    let effect: Effect.Effect<EventDeliveryOutcome> = deliverProjection({
      subject,
      payload,
      attempt: options.attempt ?? 1,
      headers: options.headers,
    }).pipe(Effect.provideService(ProjectCatalogue, project));

    if (this.captureLogs) {
      effect = effect.pipe(
        Effect.provide(
          Logger.layer([Logger.map(Logger.formatJson, (line) => void this.logs.push(line))])
        )
      );
    }

    return Effect.runPromise(effect);
  }
}
