import * as OtelTracer from '@effect/opentelemetry/OtelTracer';
import { context, propagation, trace } from '@opentelemetry/api';
import type { Effect } from 'effect';
import type { JsMsg } from 'nats';

/** Continues the trace that published the message. */
export function continueTrace<A, E, R>(message: JsMsg, effect: Effect.Effect<A, E, R>) {
  const carrier: Record<string, string> = {};
  for (const key of message.headers?.keys() ?? []) carrier[key] = message.headers?.get(key) ?? '';
  const parent = trace.getSpanContext(propagation.extract(context.active(), carrier));
  return parent ? effect.pipe(OtelTracer.withSpanContext(parent)) : effect;
}
