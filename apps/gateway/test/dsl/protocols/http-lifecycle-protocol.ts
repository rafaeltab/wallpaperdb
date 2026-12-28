import { Effect, Layer } from 'effect';
import type { FastifyInstance } from 'fastify';
import { Catalogue, type Profile } from '../../../src/capabilities/catalogue/index.js';
import { createHttpApp } from '../../../src/http/index.js';
import { Tally } from './change-signal.js';
import { Gate } from './gate.js';
import { EmptyCatalogue, httpConfig, httpTestLayer } from './http-fixture.js';

/** Answers with one Profile and no Wallpapers, and lets a test hold its reads and searches. */
export class HeldCatalogue extends EmptyCatalogue {
  readonly reads = new Tally('started Profile reads');
  readonly interruptions = new Tally('interrupted Profile reads');
  readonly searches = new Tally('started searches');
  private readGate: { readonly gate: Gate; readonly firstOnly: boolean } | undefined;
  private cleanupGate: Gate | undefined;
  private searchGate: Gate | undefined;

  constructor(private readonly answer: Profile | null = null) {
    super();
  }

  /** Holds Profile reads until the returned function is called. */
  holdReads(): () => void {
    const gate = new Gate();
    this.readGate = { gate, firstOnly: false };
    return gate.open;
  }

  /** Holds the first Profile read for as long as nothing interrupts it. */
  holdFirstRead(): void {
    this.readGate = { gate: new Gate(), firstOnly: true };
  }

  /** Keeps an interrupted Profile read cleaning up until the returned function is called. */
  holdCleanup(): () => void {
    this.cleanupGate = new Gate();
    return this.cleanupGate.open;
  }

  /** Holds Wallpaper searches until the returned function is called. */
  holdSearches(): () => void {
    this.searchGate = new Gate();
    return this.searchGate.open;
  }

  override profile() {
    return Effect.suspend(() => {
      this.reads.add();
      const held = this.readGate;
      if (!held || (held.firstOnly && this.reads.value > 1)) return Effect.succeed(this.answer);
      return held.gate.passed.pipe(
        Effect.onInterrupt(() =>
          Effect.suspend(() => {
            this.interruptions.add();
            return this.cleanupGate?.passed ?? Effect.void;
          })
        ),
        Effect.as(this.answer)
      );
    });
  }

  override search() {
    return Effect.suspend(() => {
      this.searches.add();
      return this.searchGate?.passed ?? Effect.void;
    }).pipe(Effect.andThen(super.search()));
  }
}

/** A resource that the HTTP application acquires while it starts, and releases when it stops. */
export class ControlledStartup {
  readonly acquisitions = new Tally('acquired resources');
  readonly closings = new Tally('started closings');
  closed = false;
  private readonly startupGate = new Gate();
  private readonly cleanupGate = new Gate();

  /** Starts an application that fails once it has acquired the resource. */
  failWith(failure: Error): Promise<FastifyInstance> {
    this.cleanupGate.open();
    return this.start(Effect.fail(failure));
  }

  /** Starts an application that waits for `finishStartup` once it has acquired the resource. */
  hold(signal: AbortSignal): Promise<FastifyInstance> {
    return this.start(this.startupGate.passed, signal);
  }

  finishStartup(): void {
    this.startupGate.open();
  }

  /** Lets a held application finish closing the resource. */
  finishClosing(): void {
    this.cleanupGate.open();
  }

  private start(startup: Effect.Effect<void, Error>, signal?: AbortSignal) {
    const resource = Effect.acquireRelease(
      Effect.sync(() => this.acquisitions.add()),
      () =>
        Effect.suspend(() => {
          this.closings.add();
          return this.cleanupGate.passed;
        }).pipe(
          Effect.andThen(
            Effect.sync(() => {
              this.closed = true;
            })
          )
        )
    );
    const catalogue = Layer.effect(
      Catalogue,
      resource.pipe(
        Effect.andThen(startup),
        Effect.andThen(Effect.sync(() => new EmptyCatalogue()))
      )
    );
    return createHttpApp(httpConfig, httpTestLayer().pipe(Layer.provideMerge(catalogue)), {
      signal,
    });
  }
}
