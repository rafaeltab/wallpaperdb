import * as OtelTracer from '@effect/opentelemetry/OtelTracer';
import { context, propagation, trace } from '@opentelemetry/api';
import { Clock, Effect, Exit, Metric } from 'effect';
import { z } from 'zod';
const metadata = z.object({
  id: z.string(),
  source: z.string(),
  type: z.string(),
  correlationid: z.string().optional(),
  causationid: z.string().optional(),
  causationsource: z.string().optional(),
  traceparent: z.string().optional(),
  tracestate: z.string().optional(),
  data: z
    .object({
      assetId: z.string().optional(),
      firstSourceId: z.string().optional(),
      sourceId: z.string().optional(),
      commandId: z.string().optional(),
    })
    .passthrough()
    .optional(),
});
type WorkflowMetadata = z.infer<typeof metadata>;

function workflowIdentifiers(data: WorkflowMetadata['data']) {
  if (!data) return {};
  return {
    ...(data.assetId ? { 'asset.id': data.assetId } : {}),
    ...(data.firstSourceId ? { 'source.id': data.firstSourceId } : {}),
    ...(data.sourceId ? { 'source.id': data.sourceId } : {}),
    ...(data.commandId ? { 'command.id': data.commandId } : {}),
  };
}

function eventDiagnostics(value: WorkflowMetadata | undefined) {
  if (!value) return {};
  return {
    'event.id': value.id,
    'event.source': value.source,
    'event.type': value.type,
    ...(value.correlationid ? { 'event.correlation_id': value.correlationid } : {}),
    ...(value.causationid ? { 'event.causation_id': value.causationid } : {}),
    ...(value.causationsource ? { 'event.causation_source': value.causationsource } : {}),
  };
}

/** One mechanism restores retained trace identity and records bounded workflow diagnostics. */
export function observeWorkflow<A extends string, E, R>(
  name: string,
  event: unknown,
  attributes: Readonly<Record<string, string | number>>,
  operation: Effect.Effect<A, E, R>
) {
  const parsed = metadata.safeParse(event);
  const value = parsed.success ? parsed.data : undefined;
  const diagnostics = {
    ...attributes,
    ...workflowIdentifiers(value?.data),
    ...eventDiagnostics(value),
  };
  const observed = Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis;
    yield* Effect.annotateCurrentSpan(diagnostics);
    return yield* operation.pipe(
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          const outcomeValue = Exit.isSuccess(exit) ? exit.value : 'failed';
          const durationMs = (yield* Clock.currentTimeMillis) - started;
          const outcome = { 'event.outcome': outcomeValue, 'event.duration_ms': durationMs };
          yield* Effect.annotateCurrentSpan(outcome);
          yield* Effect.logInfo('Wallpaper durable workflow transition', outcome);
          yield* Metric.update(
            Metric.counter('wallpaper.workflow.transitions.total', {
              incremental: true,
              attributes: { transition: name, outcome: outcomeValue },
            }),
            1
          );
          yield* Metric.update(
            Metric.histogram('wallpaper.workflow.duration_ms', {
              boundaries: [5, 25, 100, 500, 2000, 10000],
              attributes: { transition: name },
            }),
            durationMs
          );
        })
      )
    );
  }).pipe(Effect.annotateLogs(diagnostics), Effect.withSpan(name));
  const parent = value
    ? trace.getSpanContext(
        propagation.extract(context.active(), {
          traceparent: value.traceparent,
          tracestate: value.tracestate,
        })
      )
    : undefined;
  return parent ? observed.pipe(OtelTracer.withSpanContext(parent)) : observed;
}
