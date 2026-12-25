import * as OtelTracer from '@effect/opentelemetry/OtelTracer';
import { context as otelContext, propagation, trace } from '@opentelemetry/api';
import { Cause, Clock, Effect, Exit, Metric, Option } from 'effect';
import type { CleanupWork } from '../../capabilities/cleanup/index.js';
import type { CommandContext } from '../../capabilities/lifecycle/index.js';
import type { MaterializationWork } from '../../capabilities/materialization/index.js';
import type { SourceFailure } from '../../capabilities/sources/index.js';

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
          const outcome = Exit.isSuccess(exit) ? exit.value : 'failed';
          const durationMs = (yield* Clock.currentTimeMillis) - started;
          const diagnostic = { 'event.outcome': outcome, 'event.duration_ms': durationMs };
          yield* Effect.annotateCurrentSpan(diagnostic);
          yield* Effect.logInfo('Asset durable workflow transition', diagnostic);
          yield* Metric.update(
            Metric.counter('asset.workflow.transitions.total', {
              incremental: true,
              attributes: { transition: name, outcome },
            }),
            1
          );
          yield* Metric.update(
            Metric.histogram('asset.workflow.duration_ms', {
              boundaries: [5, 25, 100, 500, 2000, 10000],
              attributes: { transition: name },
            }),
            durationMs
          );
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

/** Only `false` means that storage failed. Alerts depend on that. */
function storageSuccess(exit: Exit.Exit<unknown, SourceFailure>) {
  if (Exit.isSuccess(exit)) return 'true';
  if (Cause.hasInterrupts(exit.cause)) return 'cancelled';
  const failure = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
  if (failure?.missing) return 'missing';
  if (failure?.bound === 'capacity' || failure?.bound === 'shutdown') return failure.bound;
  return 'false';
}

export function observeSourceStorage<A, R>(
  operation: string,
  effect: Effect.Effect<A, SourceFailure, R>
) {
  return Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis;
    return yield* effect.pipe(
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          const durationMs = (yield* Clock.currentTimeMillis) - started;
          const success = storageSuccess(exit);
          yield* Metric.update(
            Metric.counter('asset.source_storage.operations.total', {
              incremental: true,
              attributes: { operation_name: operation, operation_success: success },
            }),
            1
          );
          yield* Metric.update(
            Metric.histogram('asset.source_storage.operation_duration_ms', {
              boundaries: [5, 25, 100, 250, 500, 1000, 5000, 15000],
              attributes: { operation_name: operation },
            }),
            durationMs
          );
        })
      )
    );
  });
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
