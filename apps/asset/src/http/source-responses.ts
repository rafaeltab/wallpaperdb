import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { context as otelContext, propagation } from '@opentelemetry/api';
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
