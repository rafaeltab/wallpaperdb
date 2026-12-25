import type { IncomingHttpHeaders } from 'node:http';
import * as OtelTracer from '@effect/opentelemetry/OtelTracer';
import { context, propagation, trace } from '@opentelemetry/api';
import { Context, Effect, FiberSet, Layer } from 'effect';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { Profiles } from '../capabilities/profile/index.js';
import { Availability } from '../capabilities/availability/index.js';
import { Erasures } from '../capabilities/erasure/index.js';
import { AccessExports } from '../capabilities/access-export/index.js';
export type HttpServices = Profiles | Erasures | Availability | AccessExports;
export interface Execution {
  run<A, E>(
    effect: Effect.Effect<A, E, HttpServices>,
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<A>;
  /** For a caller that owns cancellation and passes raw HTTP headers. */
  runWithSignal<A, E>(
    effect: Effect.Effect<A, E, HttpServices>,
    signal: AbortSignal,
    headers?: IncomingHttpHeaders
  ): Promise<A>;
}
export const Execution = Context.Service<Execution>('wallpaperdb.user.http.Execution');
export const executionLayer = Layer.effect(
  Execution,
  Effect.gen(function* () {
    yield* Profiles;
    yield* Availability;
    yield* Erasures;
    yield* AccessExports;
    const fibers = yield* FiberSet.make();
    const run = yield* FiberSet.runtimePromise(fibers)<HttpServices>();
    return Execution.of({
      runWithSignal: (effect, signal, headers = {}) => {
        const active = context.active();
        const parent = (
          trace.getSpan(active) ?? trace.getSpan(propagation.extract(active, headers))
        )?.spanContext();
        return run(parent ? OtelTracer.withSpanContext(effect, parent) : effect, { signal });
      },
      run: async (effect, request, reply) => {
        const active = context.active();
        const parent = (
          trace.getSpan(active) ?? trace.getSpan(propagation.extract(active, request.headers))
        )?.spanContext();
        const controller = new AbortController();
        const abort = () => {
          if (!reply.raw.writableEnded) controller.abort();
        };
        reply.raw.once('close', abort);
        try {
          return await run(parent ? OtelTracer.withSpanContext(effect, parent) : effect, {
            signal: controller.signal,
          });
        } finally {
          reply.raw.removeListener('close', abort);
        }
      },
    });
  })
);
