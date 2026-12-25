import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { context as otelContext, propagation } from '@opentelemetry/api';
import { Cause, Clock, Effect, Exit, Metric } from 'effect';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type {
  Candidate,
  SourceChangeOutcome,
  SourceOutcome,
  SourceUpload,
} from '../capabilities/sources/index.js';

export const problem = (status: number, reason: string) => ({
  type: `https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/${reason}.md`,
  status,
  title: reason.replaceAll('-', ' '),
});
export function requestContext(request: FastifyRequest) {
  const carrier: Record<string, string> = {};
  propagation.inject(propagation.extract(otelContext.active(), request.headers), carrier);
  const correlation = request.headers['x-correlation-id'];
  return {
    occurrence: { source: 'https://wallpaperdb/asset/authors', id: randomUUID() },
    ...(typeof correlation === 'string' &&
    Buffer.byteLength(correlation) > 0 &&
    Buffer.byteLength(correlation) <= 256
      ? { correlationId: correlation }
      : {}),
    ...(carrier.traceparent ? { traceparent: carrier.traceparent } : {}),
    ...(carrier.tracestate ? { tracestate: carrier.tracestate } : {}),
  };
}
export function publicCandidate(candidate: Candidate) {
  return {
    candidateId: candidate.candidateId,
    status: candidate.status,
    operation: candidate.operation,
    expectedSourceSetRevision: candidate.expectedSourceSetRevision,
    ...(candidate.targetSourceId ? { targetSourceId: candidate.targetSourceId } : {}),
    ...(candidate.reason ? { reason: candidate.reason } : {}),
    ...(candidate.status === 'accepted'
      ? { sourceId: candidate.sourceId, sourceSetRevision: candidate.sourceSetRevision }
      : {}),
    expiresAt: candidate.expiresAt,
  };
}
export function outcome(
  reply: FastifyReply,
  result: SourceOutcome | SourceChangeOutcome,
  success = 200
) {
  if (result.kind === 'unavailable')
    return reply.code(404).type('application/problem+json').send(problem(404, 'not-found'));
  if (result.kind === 'rejected') {
    const status =
      result.reason === 'encoded-size-limit'
        ? 413
        : /conflict|already-accepted|count-limit|source-withdrawal/.test(result.reason)
          ? 409
          : 422;
    return reply.code(status).type('application/problem+json').send(problem(status, result.reason));
  }
  if (result.kind === 'changed')
    return reply.code(success).send({
      sourceSetRevision: result.sourceSetRevision,
      deliveryRevision: result.deliveryRevision,
      defaultSourceId: result.defaultSourceId,
    });
  return reply.code(success).send(publicCandidate(result.candidate));
}
export const acceptanceStatus = (result: SourceOutcome) =>
  result.kind === 'candidate' && ['accepting', 'inspecting'].includes(result.candidate.status)
    ? 202
    : 200;
type SourceUploadOperation = 'create_candidate' | 'upload_bytes' | 'accept';
const uploadDurationBuckets = [10, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000];
const uploadByteBuckets = [10240, 102400, 524288, 1048576, 5242880, 10485760, 26214400, 52428800];
function uploadOutcomeStatus(exit: Exit.Exit<SourceOutcome, unknown>) {
  if (Exit.isFailure(exit))
    return Cause.hasInterrupts(exit.cause) ? ('cancelled' as const) : ('error' as const);
  if (exit.value.kind === 'candidate' && exit.value.candidate.status !== 'rejected')
    return 'success' as const;
  return 'rejected' as const;
}
function uploadedByteLength(exit: Exit.Exit<SourceOutcome, unknown>) {
  if (!Exit.isSuccess(exit) || exit.value.kind !== 'candidate') return undefined;
  return (
    exit.value.candidate.facts?.byteLength ?? exit.value.candidate.temporary?.facts?.byteLength
  );
}
export function observeSourceUpload<E, R>(
  operation: SourceUploadOperation,
  effect: Effect.Effect<SourceOutcome, E, R>
) {
  return Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis;
    return yield* effect.pipe(
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          const durationMs = (yield* Clock.currentTimeMillis) - started;
          const status = uploadOutcomeStatus(exit);
          yield* Metric.update(
            Metric.counter('asset.source_upload.requests.total', {
              incremental: true,
              attributes: { operation, status },
            }),
            1
          );
          yield* Metric.update(
            Metric.histogram('asset.source_upload.duration_ms', {
              boundaries: uploadDurationBuckets,
              attributes: { operation },
            }),
            durationMs
          );
          const bytes = operation === 'upload_bytes' ? uploadedByteLength(exit) : undefined;
          if (bytes !== undefined)
            yield* Metric.update(
              Metric.histogram('asset.source_upload.bytes', { boundaries: uploadByteBuckets }),
              bytes
            );
        })
      )
    );
  });
}
/** Hands over an upload as it arrives. `finish` closes a connection whose upload was not read
 * to its end. */
export function receiveBytes(body: Readable, reply: FastifyReply) {
  const bytes: SourceUpload = Object.assign(body.iterator({ destroyOnReturn: false }), {
    cancel: () => {
      body.destroy();
    },
  });
  return {
    bytes,
    finish: () => {
      if (body.readableEnded) return;
      reply.header('Connection', 'close');
      reply.raw.once('finish', () => body.destroy());
    },
  };
}
