import { once } from 'node:events';
import { connect, createServer, type Socket } from 'node:net';
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  NatsTesterBuilder,
} from '@wallpaperdb/test-utils';
import { Effect, Layer, Logger, ManagedRuntime } from 'effect';
import type { MsgHdrs } from 'nats';
import { expect } from 'vitest';
import {
  NatsProjectionConsumer,
  type NatsProjectionOptions,
  natsProjectionLayer,
} from '../../../src/adapters/events/index.js';
import { LiveProjection } from '../../../src/capabilities/backfill/index.js';
import {
  ProjectCatalogue,
  type ProjectionChange,
  type ProjectionOutcome,
  ProjectionStore,
  ProjectionUnavailable,
  projectionLayer,
} from '../../../src/capabilities/projection/index.js';
import { ChangeSignal, Tally } from './change-signal.js';
import { ConsumerSignals } from './consumer-signals.js';
import { Gate } from './gate.js';

export class ControlledNatsProjection implements ProjectCatalogue {
  readonly changes: ProjectionChange[] = [];
  /** Changes whose delivery was interrupted while they were held. */
  readonly interrupted: ProjectionChange[] = [];
  outcomes: Array<ProjectionOutcome | ProjectionUnavailable> = [];
  respond:
    | ((change: ProjectionChange) => Effect.Effect<ProjectionOutcome, ProjectionUnavailable>)
    | undefined;
  defectNext = false;
  private nextGate: Gate | undefined;
  private readonly recorded = new ChangeSignal();

  record(change: ProjectionChange): Effect.Effect<ProjectionOutcome, ProjectionUnavailable> {
    return Effect.suspend(() => {
      this.changes.push(change);
      this.recorded.notify();
      if (this.defectNext) {
        this.defectNext = false;
        return Effect.die(new Error('controlled unexpected defect'));
      }
      if (this.respond) return this.respond(change);
      if (this.nextGate) {
        const gate = this.nextGate;
        this.nextGate = undefined;
        return this.completeBehind(gate, change);
      }
      const outcome = this.outcomes.shift() ?? { _tag: 'Completed' };
      return outcome instanceof ProjectionUnavailable
        ? Effect.fail(outcome)
        : Effect.succeed(outcome);
    });
  }

  /** Holds the next change until the returned function is called. */
  holdNext(): () => void {
    this.nextGate = new Gate();
    return this.nextGate.open;
  }

  /** Holds every change until the returned function is called. */
  holdAll(): () => void {
    const gate = new Gate();
    this.respond = (change) => this.completeBehind(gate, change);
    return gate.open;
  }

  /**
   * Holds each Profile deletion until the returned function is called with its Profile, before or
   * after the deletion arrives. Ignores other changes.
   */
  holdProfileDeletions(): (profileId: string) => void {
    const gates = new Map<string, Gate>();
    const gateOf = (profileId: string) => {
      const gate = gates.get(profileId) ?? new Gate();
      gates.set(profileId, gate);
      return gate;
    };
    this.respond = (change) =>
      change._tag === 'ProfileDeleted'
        ? this.completeBehind(gateOf(change.profileId), change)
        : Effect.succeed({ _tag: 'Ignored' });
    return (profileId) => gateOf(profileId).open();
  }

  private completeBehind(gate: Gate, change: ProjectionChange): Effect.Effect<ProjectionOutcome> {
    return gate.passed.pipe(
      Effect.onInterrupt(() => Effect.sync(() => void this.interrupted.push(change))),
      Effect.as({ _tag: 'Completed' })
    );
  }

  /** Waits for at least this many changes, or only for those that match. */
  waitForChanges(
    count: number,
    matches: (change: ProjectionChange) => boolean = () => true
  ): Promise<void> {
    const seen = () => this.changes.filter(matches).length;
    return this.recorded.waitUntil(
      () => seen() >= count,
      () => `${count} projected changes, but it saw ${seen()}`
    );
  }
}

/** The real projection capability over a store that applies each occurrence once. */
export async function projectOccurrences() {
  const changes: ProjectionChange[] = [];
  const occurrences = new Set<string>();
  const store = ProjectionStore.of({
    apply: (change) =>
      Effect.sync(() => {
        changes.push(change);
        const identity = JSON.stringify([change.occurrence.source, change.occurrence.id]);
        if (occurrences.has(identity)) return { _tag: 'Unchanged' };
        occurrences.add(identity);
        return { _tag: 'Applied' };
      }),
  });
  const project = await Effect.runPromise(
    ProjectCatalogue.pipe(
      Effect.provide(projectionLayer.pipe(Layer.provide(Layer.succeed(ProjectionStore, store))))
    )
  );
  return { project, changes, occurrences };
}

export async function startNatsBrokerProxy(url: string) {
  const target = new URL(url);
  const sockets = new Set<Socket>();
  const connections = new Tally('open connections');
  let forwardsReplies = true;
  const server = createServer((socket) => {
    sockets.add(socket);
    connections.add();
    const upstream = connect(Number(target.port), target.hostname);
    socket.pipe(upstream);
    upstream.on('data', (chunk) => {
      if (forwardsReplies) socket.write(chunk);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    socket.on('close', () => {
      sockets.delete(socket);
      connections.add(-1);
      upstream.destroy();
    });
    upstream.on('close', () => socket.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
  return {
    url: `nats://127.0.0.1:${address.port}`,
    connections,
    stallReplies() {
      forwardsReplies = false;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      server.close();
      await once(server, 'close');
    },
  };
}

export class NatsBrokerProtocol {
  private readonly tester;
  private observed: ConsumerSignals | undefined;
  private readonly runtimes: Array<
    ManagedRuntime.ManagedRuntime<NatsProjectionConsumer | LiveProjection, unknown>
  > = [];

  constructor(options: { defaultStreams?: boolean } = {}) {
    const Tester = createDefaultTesterBuilder()
      .with(DockerTesterBuilder)
      .with(NatsTesterBuilder)
      .build();
    let builder = new Tester().withNats((nats) => nats.withJetstream());
    if (options.defaultStreams !== false) {
      builder = builder.withStream('WALLPAPER').withStream('ASSET').withStream('PROFILE');
    }
    this.tester = builder;
  }

  get nats() {
    return this.tester.nats;
  }

  get url() {
    return this.tester.nats.config.endpoints.fromHost;
  }

  /** What consumers told the broker since the streams were last reset. */
  get signals(): ConsumerSignals {
    if (!this.observed) throw new Error('Call setup() before reading the consumer signals.');
    return this.observed;
  }

  async setup() {
    await this.tester.setup();
    this.observed = await ConsumerSignals.observe(await this.connection());
  }

  destroy() {
    return this.tester.destroy();
  }

  async manager() {
    return (await this.tester.nats.getConnection()).jetstreamManager();
  }

  connection() {
    return this.tester.nats.getConnection();
  }

  js() {
    return this.tester.nats.getJsClient();
  }

  async publish(subject: string, payload: string | object | Uint8Array, headers?: MsgHdrs) {
    const js = await this.js();
    const data =
      payload instanceof Uint8Array
        ? payload
        : typeof payload === 'string'
          ? payload
          : JSON.stringify(payload);
    return js.publish(subject, data, headers ? { headers } : undefined);
  }

  async startConsumer(
    project: ProjectCatalogue,
    options: Partial<NatsProjectionOptions> & { captureWarnings?: unknown[] } = {}
  ) {
    const { captureWarnings, ...projectionOptions } = options;
    let layer: Layer.Layer<NatsProjectionConsumer | LiveProjection, unknown> = natsProjectionLayer({
      url: this.url,
      projectionVersion: 1,
      retryDelayMs: 5,
      ...projectionOptions,
    }).pipe(Layer.provide(Layer.succeed(ProjectCatalogue, project)));

    if (captureWarnings) {
      layer = layer.pipe(
        Layer.provide(
          Logger.layer([
            Logger.make(({ logLevel, message }) => {
              if (logLevel === 'Warn') captureWarnings.push(message);
            }),
          ])
        )
      );
    }

    const runtime = ManagedRuntime.make(layer);
    this.runtimes.push(runtime);
    const adapter = await runtime.runPromise(NatsProjectionConsumer);
    return { runtime, isHealthy: () => Effect.runPromise(adapter.check()) };
  }

  startLiveProjection(project: ProjectCatalogue, options: Partial<NatsProjectionOptions> = {}) {
    const runtime = ManagedRuntime.make(
      natsProjectionLayer({
        url: this.url,
        projectionVersion: 1,
        shutdownTimeoutMs: 100,
        ...options,
      }).pipe(Layer.provide(Layer.succeed(ProjectCatalogue, project)))
    );
    this.runtimes.push(runtime);
    return {
      runtime,
      ready: () => runtime.runPromise(LiveProjection),
      catchUp: () => runtime.runPromise(LiveProjection.use((live) => live.catchUp())),
    };
  }

  async listConsumers(stream: string): Promise<string[]> {
    const names: string[] = [];
    for await (const { name } of (await this.manager()).consumers.list(stream)) names.push(name);
    return names.sort();
  }

  async consumerPending(stream: string, consumerName: string) {
    const manager = await this.manager();
    const info = await manager.consumers.info(stream, consumerName);
    return { waiting: info.num_pending, unacknowledged: info.num_ack_pending };
  }

  async expectAcknowledged(stream: string, consumerName: string) {
    await this.signals.waitForBrokerState(
      async () => {
        const { waiting, unacknowledged } = await this.consumerPending(stream, consumerName);
        return waiting + unacknowledged === 0;
      },
      () => `${consumerName} to acknowledge every event of ${stream}`
    );
  }

  async readQuarantine(count = 1) {
    const manager = await this.manager();
    const quarantined = async () =>
      (await manager.streams.info('GATEWAY_QUARANTINE')).state.messages;
    await this.signals.waitForBrokerState(
      async () => (await quarantined()) >= count,
      () => `${count} quarantined events`
    );
    expect(await quarantined()).toBe(count);
    const message = await manager.streams.getMessage('GATEWAY_QUARANTINE', {
      last_by_subj: 'gateway.quarantine',
    });
    return JSON.parse(new TextDecoder().decode(message.data));
  }

  async stopAllConsumers() {
    await Promise.all(this.runtimes.splice(0).map((runtime) => runtime.dispose()));
  }

  async resetStreams() {
    await this.stopAllConsumers();
    await this.tester.nats.purgeAllStreams();
    const manager = await this.manager();
    try {
      await manager.streams.purge('GATEWAY_QUARANTINE');
    } catch {
      /* May not exist. */
    }
    this.signals.clear();
  }
}
