import type { IncomingHttpHeaders } from 'node:http';
import { Readable } from 'node:stream';
import * as OtelTracer from '@effect/opentelemetry/OtelTracer';
import { context, propagation, trace } from '@opentelemetry/api';
import { Context, Effect, FiberSet, Layer } from 'effect';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { AuthorAuthentication } from '../adapters/authors/index.js';
import { TemporaryPictures } from '../capabilities/sources/index.js';
import { type OwnerExecution, ownerRequests } from './owner-requests.js';
import { outcome, problem, receiveBytes, requestContext } from './source-responses.js';

export const TemporaryPictureExecution = Context.Service<OwnerExecution<TemporaryPictures>>(
  'wallpaperdb.asset.http.TemporaryPictureExecution'
);
export const temporaryPictureExecutionLayer = Layer.effect(
  TemporaryPictureExecution,
  Effect.gen(function* () {
    yield* AuthorAuthentication;
    yield* TemporaryPictures;
    const fibers = yield* FiberSet.make();
    const run = yield* FiberSet.runtimePromise(fibers)<AuthorAuthentication | TemporaryPictures>();
    return {
      run: <A, E>(
        effect: Effect.Effect<A, E, AuthorAuthentication | TemporaryPictures>,
        headers: IncomingHttpHeaders,
        signal?: AbortSignal
      ) => {
        const parent = trace.getSpan(propagation.extract(context.active(), headers))?.spanContext();
        return run(parent ? OtelTracer.withSpanContext(effect, parent) : effect, { signal });
      },
    };
  })
);

// Asset validates the values themselves, so an impossible region is a domain outcome.
const region = z
  .object({
    x: z.number().finite(),
    y: z.number().finite(),
    width: z.number().finite(),
    height: z.number().finite(),
  })
  .strict();

const failure = (description: string) => ({
  description,
  content: { 'application/problem+json': { schema: { $ref: 'ProblemDetails#' } } },
});
const schema = {
  tags: ['Temporary pictures'],
  security: [{ ownerSession: [] }],
  response: {
    400: failure('The request is malformed'),
    401: failure('The Owner is not signed in'),
    404: failure('The candidate is not available to this Owner'),
    409: failure('The candidate already holds other bytes or another crop'),
    413: failure("The picture exceeds the policy's temporary input limit"),
    422: failure('The crop is not a square part of the picture, or nothing is ready to crop'),
    503: failure(
      'Processing is busy, took too long or is temporarily unavailable. Retry-After says when to retry'
    ),
  },
};

/** The server closes a connection that stays silent, which processing does. Its own deadline
 * bounds it instead. The next request on the connection gets the server's limit again. */
const allowSilence = (reply: FastifyReply) => reply.raw.setTimeout(0, () => undefined);

/** Routes for a picture that Asset has to crop before it can become a Source. */
export function registerTemporaryPictureRoutes(
  app: FastifyInstance,
  execution: OwnerExecution<TemporaryPictures>
) {
  const run = ownerRequests(execution);
  const invalid = (reply: FastifyReply) =>
    reply.code(400).type('application/problem+json').send(problem(400, 'invalid-request'));
  app.put<{ Params: { assetId: string; candidateId: string } }>(
    '/assets/:assetId/source-candidates/:candidateId/temporary-picture',
    { schema: { ...schema, summary: 'Upload a private picture for Asset to crop' } },
    (request, reply) => {
      if (!(request.body instanceof Readable)) return invalid(reply);
      request.body.once('end', () => allowSilence(reply));
      const { bytes, finish } = receiveBytes(request.body, reply);
      return run(
        request,
        reply,
        (owner) =>
          TemporaryPictures.use((pictures) =>
            pictures.upload(
              owner,
              request.params.assetId,
              request.params.candidateId,
              bytes,
              requestContext(request)
            )
          ),
        (result) => {
          finish();
          return outcome(reply, result);
        }
      );
    }
  );
  app.post<{ Params: { assetId: string; candidateId: string } }>(
    '/assets/:assetId/source-candidates/:candidateId/crop',
    {
      schema: {
        ...schema,
        summary: 'Crop the uploaded picture into the candidate Source',
        description:
          'The region is a fraction of the picture as displayed, after its orientation is applied, and square in displayed pixels. A candidate takes one region.',
        body: zodToJsonSchema(region),
      },
      validatorCompiler: () => (value: unknown) => {
        const parsed = region.safeParse(value);
        return parsed.success
          ? { value: parsed.data }
          : { error: new Error('Invalid crop region') };
      },
    },
    (request, reply) => {
      const body = region.safeParse(request.body);
      if (!body.success) return invalid(reply);
      allowSilence(reply);
      return run(
        request,
        reply,
        (owner) =>
          TemporaryPictures.use((pictures) =>
            pictures.crop(
              owner,
              request.params.assetId,
              request.params.candidateId,
              body.data,
              requestContext(request)
            )
          ),
        (result) => outcome(reply, result)
      );
    }
  );
}
