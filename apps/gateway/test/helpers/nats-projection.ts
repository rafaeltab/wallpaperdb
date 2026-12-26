import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  NatsTesterBuilder,
} from '@wallpaperdb/test-utils';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { afterAll, afterEach, beforeAll, expect } from 'vitest';
import {
  NatsProjectionConsumer,
  type NatsProjectionOptions,
  natsProjectionLayer,
} from '../../src/adapters/events/index.js';
import {
  ProjectCatalogue,
  type ProjectionChange,
  type ProjectionOutcome,
  ProjectionUnavailable,
} from '../../src/capabilities/projection/index.js';

export const timestamp = '2026-09-15T12:00:00.000Z';

export const publishedConsumer = 'gateway-wallpaper-published-v1';

export const publishedData = {
  wallpaperId: 'wlpr_nats_contract',
  contributorId: 'user_nats_contract',
  assetId: 'ast_nats_contract',
  firstSourceId: 'src_nats_contract',
  initialAnalysisSourceId: 'src_nats_contract',
};
export const publishedEvent = (id: string) =>
  JSON.stringify({ eventId: id, eventType: 'wallpaper.published', timestamp, ...publishedData });

export class ControlledProjection implements ProjectCatalogue {
  readonly changes: ProjectionChange[] = [];
  outcomes: Array<ProjectionOutcome | ProjectionUnavailable> = [];
  nextEffect: Effect.Effect<ProjectionOutcome, ProjectionUnavailable> | undefined;
  everyEffect: Effect.Effect<ProjectionOutcome, ProjectionUnavailable> | undefined;
  defectNext = false;

  record(change: ProjectionChange): Effect.Effect<ProjectionOutcome, ProjectionUnavailable> {
    return Effect.suspend(() => {
      this.changes.push(change);
      if (this.defectNext) {
        this.defectNext = false;
        return Effect.die(new Error('controlled unexpected defect'));
      }
      if (this.everyEffect) return this.everyEffect;
      if (this.nextEffect) {
        const effect = this.nextEffect;
        this.nextEffect = undefined;
        return effect;
      }
      const outcome = this.outcomes.shift() ?? { _tag: 'Completed' };
      return outcome instanceof ProjectionUnavailable
        ? Effect.fail(outcome)
        : Effect.succeed(outcome);
    });
  }
}

/** Owns a broker for the calling suite, and the consumers each test starts against it. */
export function natsProjectionFixture() {
  const Tester = createDefaultTesterBuilder()
    .with(DockerTesterBuilder)
    .with(NatsTesterBuilder)
    .build();
  const tester = new Tester()
    .withNats((nats) => nats.withJetstream())
    .withStream('WALLPAPER')
    .withStream('ASSET')
    .withStream('PROFILE');
  const consumers: Array<ManagedRuntime.ManagedRuntime<NatsProjectionConsumer, unknown>> = [];
  beforeAll(async () => {
    await tester.setup();
  });
  afterAll(async () => {
    await tester.destroy();
  });
  afterEach(async () => {
    await Promise.all(consumers.splice(0).map((consumer) => consumer.dispose()));
    await tester.nats.purgeAllStreams();
    const manager = await (await tester.nats.getConnection()).jetstreamManager();
    try {
      await manager.streams.purge('GATEWAY_QUARANTINE');
    } catch {
      /* A startup failure may precede quarantine creation. */
    }
  });

  async function consumer(project: ProjectCatalogue, options: Partial<NatsProjectionOptions> = {}) {
    const runtime = ManagedRuntime.make(
      natsProjectionLayer({
        url: tester.nats.config.endpoints.fromHost,
        projectionVersion: 1,
        retryDelayMs: 5,
        ...options,
      }).pipe(Layer.provide(Layer.succeed(ProjectCatalogue, project)))
    );
    consumers.push(runtime);
    const adapter = await runtime.runPromise(NatsProjectionConsumer);
    return { runtime, adapter };
  }

  async function publish(payload: string): Promise<void> {
    await (await tester.nats.getJsClient()).publish('wallpaper.published', payload);
  }

  async function pending() {
    const manager = await (await tester.nats.getConnection()).jetstreamManager();
    const info = await manager.consumers.info('WALLPAPER', publishedConsumer);
    return { waiting: info.num_pending, unacknowledged: info.num_ack_pending };
  }

  async function acknowledged(): Promise<void> {
    await expect
      .poll(pending, { timeout: 10000, interval: 20 })
      .toEqual({ waiting: 0, unacknowledged: 0 });
  }

  return { tester, consumer, publish, pending, acknowledged };
}
