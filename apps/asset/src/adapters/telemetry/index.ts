import * as OtelTracer from '@effect/opentelemetry/OtelTracer';
import { context as otelContext, propagation, trace } from '@opentelemetry/api';
import { Clock, Effect, Exit, Option } from 'effect';
import type { CleanupWork } from '../../capabilities/cleanup/index.js';
import type { CommandContext } from '../../capabilities/lifecycle/index.js';
import type { MaterializationWork } from '../../capabilities/materialization/index.js';

export function observeWorkflow<A extends string, E, R>(
  name: string,
  context: CommandContext | undefined,
  attributes: Readonly<Record<string, string | number>>,
  effect: Effect.Effect<A, E, R>
) {
  const observed = Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis;
    yield* Effect.annotateCurrentSpan(attributes);
    return yield* effect.pipe(
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          const diagnostic = {
            'event.outcome': Exit.isSuccess(exit) ? exit.value : 'failed',
            'event.duration_ms': (yield* Clock.currentTimeMillis) - started,
          };
          yield* Effect.annotateCurrentSpan(diagnostic);
          yield* Effect.logInfo('Asset durable workflow transition', diagnostic);
        })
      )
    );
  }).pipe(Effect.annotateLogs(attributes), Effect.withSpan(name));
  const parent =
    context &&
    trace.getSpanContext(
      propagation.extract(otelContext.active(), {
        traceparent: context.traceparent,
        tracestate: context.tracestate,
      })
    );
  return parent ? observed.pipe(OtelTracer.withSpanContext(parent)) : observed;
}

/** Restore the initiating operation across the durable handoff. Responsibility,
 * claim and notification identities remain distinct from that operation. */
export function observeCleanup<A extends string, E, R>(
  name: string,
  work: Pick<CleanupWork, 'id' | 'assetId' | 'target' | 'context'> &
    Partial<Pick<CleanupWork, 'attempts' | 'leaseId'>>,
  effect: Effect.Effect<A, E, R>,
  extra: Readonly<Record<string, string | number>> = {}
) {
  const context = work.context;
  return observeWorkflow(
    name,
    context,
    {
      'cleanup.responsibility_id': work.id,
      'asset.id': work.assetId,
      ...(work.target.kind === 'source'
        ? { 'source.id': work.target.sourceId }
        : { 'candidate.id': work.target.candidateId }),
      ...(work.attempts === undefined ? {} : { 'event.delivery_attempt': work.attempts }),
      ...(work.leaseId ? { 'cleanup.lease_id': work.leaseId } : {}),
      ...(context
        ? {
            'event.causation_id': context.occurrence.id,
            'event.causation_source': context.occurrence.source,
          }
        : {}),
      ...(context?.correlationId ? { 'event.correlation_id': context.correlationId } : {}),
      ...extra,
    },
    effect
  );
}

export const currentTraceContext: Effect.Effect<
  Pick<CommandContext, 'traceparent' | 'tracestate'>
> = Effect.gen(function* () {
  const carrier: Record<string, string> = {};
  const span = yield* OtelTracer.currentOtelSpan.pipe(Effect.option);
  propagation.inject(
    Option.isSome(span) ? trace.setSpan(otelContext.active(), span.value) : otelContext.active(),
    carrier
  );
  return {
    ...(carrier.traceparent ? { traceparent: carrier.traceparent } : {}),
    ...(carrier.tracestate ? { tracestate: carrier.tracestate } : {}),
  };
});

export function observeMaterialization<A extends string, E, R>(
  name: string,
  work: Pick<MaterializationWork, 'assetId' | 'applicationId' | 'context'> &
    Partial<Pick<MaterializationWork, 'attempts' | 'leaseId' | 'generation'>>,
  effect: Effect.Effect<A, E, R>,
  extra: Readonly<Record<string, string | number>> = {}
) {
  const context = work.context;
  return observeWorkflow(
    name,
    context,
    {
      'asset.id': work.assetId,
      'application.id': work.applicationId,
      ...(work.generation === undefined ? {} : { 'materialization.generation': work.generation }),
      ...(work.attempts === undefined ? {} : { 'event.delivery_attempt': work.attempts }),
      ...(work.leaseId ? { 'materialization.lease_id': work.leaseId } : {}),
      ...(context
        ? {
            'event.causation_id': context.occurrence.id,
            'event.causation_source': context.occurrence.source,
          }
        : {}),
      ...(context?.correlationId ? { 'event.correlation_id': context.correlationId } : {}),
      ...extra,
    },
    effect
  );
}
