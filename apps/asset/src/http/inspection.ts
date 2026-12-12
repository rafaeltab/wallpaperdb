import type { IncomingHttpHeaders } from 'node:http';
import { Effect } from 'effect';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import {
  Inspection,
  type CapabilitySnapshot,
  type DefaultMetadata,
  type InspectionPort,
} from '../capabilities/inspection/index.js';

export interface InspectionExecution {
  run<A, E>(
    effect: Effect.Effect<A, E, Inspection>,
    headers: IncomingHttpHeaders,
    signal?: AbortSignal
  ): Promise<A>;
}
const problemBase = 'https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/';
const outcomes = {
  'asset-not-found': { status: 404, title: 'Asset not found' },
  'metadata-pending': { status: 503, title: 'Metadata pending' },
  'source-uninspectable': { status: 422, title: 'Source uninspectable' },
  'inspection-failed': { status: 500, title: 'Inspection failed' },
  'processing-unavailable': { status: 503, title: 'Processing unavailable' },
} as const;
/** A bounded hint for a temporary dependency outage; it promises no recovery time. */
const dependencyRetryAfterSeconds = 5;

const depth = z.union([
  z.object({ kind: z.literal('single'), bits: z.number().int() }).strict(),
  z
    .object({ kind: z.literal('gain-map'), baseBits: z.number().int(), mapBits: z.number().int() })
    .strict(),
]);
const characteristics = {
  format: z.enum(['jpg', 'png', 'webp', 'avif', 'gif']),
  range: z.enum(['sdr', 'hdr']).nullable().describe('Null is an explicit unknown.'),
  gamut: z
    .enum(['srgb', 'p3', 'rec2020'])
    .nullable()
    .describe('Primaries only, not a transfer encoding. Null is unknown.'),
  depth: depth.nullable().describe('Coded sample depth. Null is unknown.'),
  alpha: z.enum(['opaque', 'binary', 'fractional']).nullable().describe('Null is unknown.'),
};
const snapshot = z
  .object({
    assetId: z.string(),
    revision: z
      .string()
      .regex(/^(0|[1-9][0-9]*)$/)
      .describe('Delivery revision; 0 only for an Asset that has never accepted a Source.'),
    terminal: z.boolean(),
    nativeCoverage: z.array(z.object({ width: z.number().int(), height: z.number().int() })),
    limits: z.array(
      z.object({
        maxWidth: z.number().int(),
        maxHeight: z.number().int(),
        maxPixels: z.number().int(),
        maxAnimationFrames: z
          .number()
          .int()
          .describe('Most Source frames an animated output decodes.'),
        maxAnimationPixels: z
          .number()
          .int()
          .describe('Most Source frames times Source frame pixels an animated output decodes.'),
        maxOutputBytes: z.number().int().describe('Largest generated encoded output.'),
        fits: z.array(z.enum(['inside', 'contain', 'cover', 'fill'])),
      })
    ),
    capabilities: z.array(
      z.object({
        kind: z
          .enum(['qualified', 'original-only'])
          .describe('Original-only rows offer exact Source bytes at their native size.'),
        ...characteristics,
        motion: z.enum(['static', 'animated']).nullable(),
        coverage: z.array(
          z.object({ nativeIndex: z.number().int(), limitsIndex: z.number().int().nullable() })
        ),
      })
    ),
  })
  .describe('Complete joint capabilities and native coverage; never Source inventory.');
const metadata = z.object({
  assetId: z.string(),
  revision: z.string(),
  readiness: z
    .enum(['ready', 'original-only'])
    .describe('Original-only: an unknown fact prevents transformations of the Default Source.'),
  width: z.number().int().describe('Displayed width of the Default Source.'),
  height: z.number().int().describe('Displayed height of the Default Source.'),
  ...characteristics,
  motion: z.enum(['static', 'animated']),
  capabilities: snapshot,
});
const problemSchema = (name: keyof typeof outcomes, retry: boolean) => ({
  description: `${outcomes[name].title}${retry ? ' (with Retry-After)' : ''}`,
  ...(retry ? { headers: { 'Retry-After': { schema: { type: 'integer', minimum: 1 } } } } : {}),
  content: { 'application/problem+json': { schema: { $ref: 'ProblemDetails#' } } },
});
const params = { type: 'object', properties: { assetId: { type: 'string' } } };

function problem(reply: FastifyReply, name: keyof typeof outcomes, retryAfter?: number) {
  const { status, title } = outcomes[name];
  if (retryAfter !== undefined) reply.header('Retry-After', String(retryAfter));
  return reply
    .code(status)
    .type('application/problem+json')
    .send({ type: `${problemBase}${name}.md`, title, status });
}

/** Public byte-free reads. Neither read starts, restarts or waits for inspection. */
export function registerInspectionRoutes(app: FastifyInstance, execution: InspectionExecution) {
  const run = async <A>(
    request: FastifyRequest,
    reply: FastifyReply,
    call: (inspection: InspectionPort) => Effect.Effect<A, unknown>,
    respond: (value: A) => unknown
  ) => {
    reply.header('Cache-Control', 'no-store');
    const controller = new AbortController();
    const abort = () => controller.abort();
    request.raw.once('aborted', abort);
    try {
      const result = await execution.run(
        Effect.gen(function* () {
          return { ok: true as const, value: yield* call(yield* Inspection) };
        }).pipe(Effect.catch(() => Effect.succeed({ ok: false as const }))),
        request.headers,
        controller.signal
      );
      return result.ok
        ? await respond(result.value)
        : problem(reply, 'processing-unavailable', dependencyRetryAfterSeconds);
    } finally {
      request.raw.off('aborted', abort);
    }
  };
  app.get<{ Params: { assetId: string } }>(
    '/assets/:assetId/capabilities',
    {
      schema: {
        summary: 'Read the complete Asset capability snapshot without reading image bytes',
        tags: ['Delivery'],
        security: [],
        params,
        response: {
          200: zodToJsonSchema(snapshot),
          404: problemSchema('asset-not-found', false),
          503: problemSchema('processing-unavailable', true),
        },
      },
    },
    (request, reply) =>
      run(
        request,
        reply,
        (inspection) => inspection.capabilities(request.params.assetId),
        (result) =>
          result.kind === 'capabilities'
            ? reply.send(result.snapshot satisfies CapabilitySnapshot)
            : problem(reply, 'asset-not-found')
      )
  );
  app.get<{ Params: { assetId: string } }>(
    '/assets/:assetId/metadata',
    {
      schema: {
        summary: 'Read Default Source reference facts and current capabilities without bytes',
        description:
          'Readiness concerns only the Default Source. Other ready Sources may still satisfy delivery while this read is pending or failed.',
        tags: ['Delivery'],
        security: [],
        params,
        response: {
          200: zodToJsonSchema(metadata),
          404: problemSchema('asset-not-found', false),
          422: problemSchema('source-uninspectable', false),
          500: problemSchema('inspection-failed', false),
          503: {
            description:
              'Default Source inspection is pending (metadata-pending), or a dependency is temporarily unavailable (processing-unavailable)',
            headers: { 'Retry-After': { schema: { type: 'integer', minimum: 1 } } },
            content: { 'application/problem+json': { schema: { $ref: 'ProblemDetails#' } } },
          },
        },
      },
    },
    (request, reply) =>
      run(
        request,
        reply,
        (inspection) => inspection.metadata(request.params.assetId),
        (result) => {
          switch (result.kind) {
            case 'metadata':
              return reply.send(result.metadata satisfies DefaultMetadata);
            case 'pending':
              return problem(reply, 'metadata-pending', result.retryAfterSeconds);
            case 'uninspectable':
              return problem(reply, 'source-uninspectable');
            case 'failed':
              return problem(reply, 'inspection-failed');
            case 'unavailable':
              return problem(reply, 'asset-not-found');
            default:
              return result satisfies never;
          }
        }
      )
  );
}
