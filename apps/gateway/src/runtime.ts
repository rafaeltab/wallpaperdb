import * as OtelTracer from '@effect/opentelemetry/OtelTracer';
import { context, trace } from '@opentelemetry/api';
import { Context, Effect, FiberSet, Layer } from 'effect';
import type { Admission } from './capabilities/admission/index.js';
import type { Availability } from './capabilities/availability/index.js';
import type { Backfills } from './capabilities/backfill/index.js';
import type { Catalogue } from './capabilities/catalogue/index.js';

export type HttpServices = Catalogue | Admission | Availability | Backfills;

/** Built once with the application, after the process has initialized the SDK. */
export const gatewayTracingLayer = OtelTracer.layerWithoutOtelTracer.pipe(
  Layer.provide(Layer.sync(OtelTracer.OtelTracer, () => trace.getTracer('wallpaperdb.gateway')))
);

/** Bind the current transport context at the foreign-framework invocation. */
function traceGatewayEffect<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  const parent = trace.getSpan(context.active())?.spanContext();
  return parent ? OtelTracer.withSpanContext(effect, parent) : effect;
}

export class HttpExecution extends Context.Service<
  HttpExecution,
  {
    run<A, E>(effect: Effect.Effect<A, E, HttpServices>, options?: Effect.RunOptions): Promise<A>;
    awaitIdle(signal: AbortSignal): Promise<void>;
    drain(timeoutMs: number): Effect.Effect<void>;
  }
>()('wallpaperdb.gateway.http.Execution') {}

/** Requests share services and remain owned by the application's resource scope. */
export const httpExecutionLayer = Layer.effect(
  HttpExecution,
  Effect.gen(function* () {
    const requests = yield* FiberSet.make();
    const run = yield* FiberSet.runtimePromise(requests)<HttpServices>();
    const pending = new WeakMap<AbortSignal, Set<Promise<unknown>>>();
    let draining = false;
    return HttpExecution.of({
      run: (effect, options) => {
        const promise = run(draining ? Effect.interrupt : traceGatewayEffect(effect), options);
        const signal = options?.signal;
        if (signal) {
          const work = pending.get(signal) ?? new Set<Promise<unknown>>();
          pending.set(signal, work);
          work.add(promise);
          const settled = () => {
            work.delete(promise);
          };
          void promise.then(settled, settled);
        }
        return promise;
      },
      awaitIdle: async (signal) => {
        const work = pending.get(signal);
        while (work?.size) await Promise.allSettled(work);
      },
      drain: Effect.fn('http.drain')(function* (timeoutMs: number) {
        draining = true;
        yield* FiberSet.awaitEmpty(requests).pipe(Effect.timeoutOption(timeoutMs));
        yield* FiberSet.clear(requests);
      }),
    });
  })
).pipe(Layer.provide(gatewayTracingLayer));
