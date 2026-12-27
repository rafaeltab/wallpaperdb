import { Readable } from 'node:stream';
import type { Effect } from 'effect';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { Sources, type SourcesPort } from '../capabilities/sources/index.js';
import type { Owner } from '../capabilities/lifecycle/index.js';
import { type OwnerExecution, ownerRequests } from './owner-requests.js';
import {
  acceptanceStatus,
  observeSourceUpload,
  outcome,
  problem,
  publicCandidate,
  receiveBytes,
  requestContext,
} from './source-responses.js';
export type SourceExecution = OwnerExecution<Sources>;
const intent = z
  .object({
    operation: z.enum(['add', 'replace-one', 'replace-set']),
    expectedSourceSetRevision: z.string().regex(/^(0|[1-9][0-9]{0,39})$/),
    targetSourceId: z.string().min(1).max(256).optional(),
  })
  .strict();
const mutationOptions = {
  schema: { body: zodToJsonSchema(intent) },
  // Zod owns this HTTP contract. Avoid AJV coercing numeric revisions or stripping forbidden fields.
  validatorCompiler: () => (value: unknown) => {
    const parsed = intent.safeParse(value);
    return parsed.success
      ? { value: parsed.data }
      : { error: new Error('Invalid candidate intent') };
  },
};
const sourceRevision = z
  .object({ expectedSourceSetRevision: z.string().regex(/^(0|[1-9][0-9]{0,39})$/) })
  .strict();
const defaultInput = sourceRevision.extend({ sourceId: z.string().min(1).max(256) }).strict();
// Asset validates the values themselves, so an impossible region is a domain outcome.
const cropRegion = z
  .object({
    x: z.number().finite(),
    y: z.number().finite(),
    width: z.number().finite(),
    height: z.number().finite(),
  })
  .strict();
const problemSchema = (description: string) => ({
  description,
  content: { 'application/problem+json': { schema: { $ref: 'ProblemDetails#' } } },
});
const temporaryPictureSchema = {
  tags: ['Temporary pictures'],
  security: [{ ownerSession: [] }],
  response: {
    400: problemSchema('The request is malformed'),
    401: problemSchema('The Owner is not signed in'),
    404: problemSchema('The candidate is not available to this Owner'),
    409: problemSchema('The candidate already holds other bytes or another crop'),
    413: problemSchema("The picture exceeds the policy's temporary input limit"),
    422: problemSchema('The crop is not a square part of the picture, or nothing is ready to crop'),
    503: problemSchema(
      'Processing is busy, took too long or is temporarily unavailable. Retry-After says when to retry'
    ),
  },
};
/** The server closes a connection that stays silent, which processing does. Its own deadline
 * bounds it instead. The next request on the connection gets the server's limit again. */
const allowSilence = (reply: FastifyReply) => reply.raw.setTimeout(0, () => undefined);
function sourceChangeOptions(schema: z.AnyZodObject) {
  return {
    schema: { body: zodToJsonSchema(schema) },
    validatorCompiler: () => (value: unknown) => {
      const parsed = schema.safeParse(value);
      return parsed.success
        ? { value: parsed.data }
        : { error: new Error('Invalid Source mutation') };
    },
  };
}
export function registerSourceRoutes(app: FastifyInstance, execution: SourceExecution) {
  app.addHook('onRoute', (route) => {
    if (route.url.startsWith('/asset-types/') || route.url.startsWith('/assets/'))
      route.schema = { tags: ['Sources'], security: [{ ownerSession: [] }], ...route.schema };
  });
  // Returning the raw stream avoids Fastify buffering an entire encoded image.
  app.addContentTypeParser('application/octet-stream', (_request, payload, done) =>
    done(null, payload)
  );
  const requests = ownerRequests(execution);
  const run = <A>(
    request: FastifyRequest,
    reply: FastifyReply,
    call: (sources: SourcesPort, owner: Owner) => Effect.Effect<A, unknown>,
    respond: (value: A) => unknown
  ) => requests(request, reply, (owner) => Sources.use((sources) => call(sources, owner)), respond);
  app.get<{ Params: { type: string } }>('/asset-types/:type/policy', (request, reply) =>
    run(
      request,
      reply,
      (sources, owner) => sources.policy(owner, request.params.type),
      (result) =>
        result.kind === 'policy'
          ? reply.send({
              policy: result.policy,
              animation: result.animation,
              temporaryInput: result.temporaryInput,
              revision: result.revision,
            })
          : reply.code(404).type('application/problem+json').send(problem(404, 'not-found'))
    )
  );
  const discoveryQuery = z
    .object({ candidateCursor: z.string().min(1).max(256).optional() })
    .strict();
  app.get<{ Params: { assetId: string } }>(
    '/assets/:assetId/sources',
    { schema: { querystring: zodToJsonSchema(discoveryQuery) } },
    (request, reply) => {
      const query = discoveryQuery.safeParse(request.query);
      if (!query.success)
        return reply
          .code(400)
          .type('application/problem+json')
          .send(problem(400, 'invalid-request'));
      return run(
        request,
        reply,
        (sources, owner) => sources.list(owner, request.params.assetId, query.data.candidateCursor),
        (result) =>
          result.kind === 'found'
            ? reply.send({
                ...result.asset,
                sources: result.asset.sources.map(({ sourceId, facts }) => ({ sourceId, facts })),
                candidates: result.asset.candidates.map(publicCandidate),
              })
            : reply.code(404).type('application/problem+json').send(problem(404, 'not-found'))
      );
    }
  );
  app.put<{ Params: { assetId: string } }>(
    '/assets/:assetId/default-source',
    sourceChangeOptions(defaultInput),
    (request, reply) => {
      const body = defaultInput.safeParse(request.body);
      if (!body.success)
        return reply
          .code(400)
          .type('application/problem+json')
          .send(problem(400, 'invalid-request'));
      return run(
        request,
        reply,
        (sources, owner) =>
          sources.selectDefault(
            owner,
            request.params.assetId,
            body.data.sourceId,
            body.data.expectedSourceSetRevision,
            requestContext(request)
          ),
        (result) => outcome(reply, result)
      );
    }
  );
  app.delete<{ Params: { assetId: string; sourceId: string } }>(
    '/assets/:assetId/sources/:sourceId',
    sourceChangeOptions(sourceRevision),
    (request, reply) => {
      const body = sourceRevision.safeParse(request.body);
      if (!body.success)
        return reply
          .code(400)
          .type('application/problem+json')
          .send(problem(400, 'invalid-request'));
      return run(
        request,
        reply,
        (sources, owner) =>
          sources.withdraw(
            owner,
            request.params.assetId,
            request.params.sourceId,
            body.data.expectedSourceSetRevision,
            requestContext(request)
          ),
        (result) => outcome(reply, result)
      );
    }
  );
  app.post<{ Params: { assetId: string } }>(
    '/assets/:assetId/source-candidates',
    mutationOptions,
    (request, reply) => {
      const body = intent.safeParse(request.body);
      const key = z
        .string()
        .regex(/^[\x21-\x7e]{1,128}$/)
        .safeParse(request.headers['idempotency-key']);
      if (!body.success || !key.success)
        return reply
          .code(400)
          .type('application/problem+json')
          .send(problem(400, 'invalid-request'));
      return run(
        request,
        reply,
        (sources, owner) =>
          observeSourceUpload(
            'create_candidate',
            sources.create(owner, request.params.assetId, {
              ...body.data,
              idempotencyKey: key.data,
              context: requestContext(request),
            })
          ),
        (result) => {
          if (result.kind === 'candidate')
            reply.header(
              'Location',
              `/assets/${encodeURIComponent(request.params.assetId)}/source-candidates/${encodeURIComponent(result.candidate.candidateId)}`
            );
          return outcome(reply, result, 201);
        }
      );
    }
  );
  app.get<{ Params: { assetId: string; candidateId: string } }>(
    '/assets/:assetId/source-candidates/:candidateId',
    (request, reply) =>
      run(
        request,
        reply,
        (sources, owner) =>
          sources.status(owner, request.params.assetId, request.params.candidateId),
        (result) => outcome(reply, result)
      )
  );
  app.delete<{ Params: { assetId: string; candidateId: string } }>(
    '/assets/:assetId/source-candidates/:candidateId',
    (request, reply) =>
      run(
        request,
        reply,
        (sources, owner) =>
          sources.cancel(
            owner,
            request.params.assetId,
            request.params.candidateId,
            requestContext(request)
          ),
        (result) => outcome(reply, result)
      )
  );
  app.put<{ Params: { assetId: string; candidateId: string } }>(
    '/assets/:assetId/source-candidates/:candidateId/bytes',
    (request, reply) => {
      if (!(request.body instanceof Readable))
        return reply
          .code(400)
          .type('application/problem+json')
          .send(problem(400, 'invalid-request'));
      const { bytes, finish } = receiveBytes(request.body, reply);
      return run(
        request,
        reply,
        (sources, owner) =>
          observeSourceUpload(
            'upload_bytes',
            sources.upload(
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
  app.put<{ Params: { assetId: string; candidateId: string } }>(
    '/assets/:assetId/source-candidates/:candidateId/temporary-picture',
    {
      schema: {
        ...temporaryPictureSchema,
        summary: 'Upload a private picture for Asset to crop',
      },
    },
    (request, reply) => {
      if (!(request.body instanceof Readable))
        return reply
          .code(400)
          .type('application/problem+json')
          .send(problem(400, 'invalid-request'));
      request.body.once('end', () => allowSilence(reply));
      const { bytes, finish } = receiveBytes(request.body, reply);
      return run(
        request,
        reply,
        (sources, owner) =>
          sources.uploadTemporary(
            owner,
            request.params.assetId,
            request.params.candidateId,
            bytes,
            requestContext(request)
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
        ...temporaryPictureSchema,
        summary: 'Crop the uploaded picture into the candidate Source',
        description:
          'The region is a fraction of the picture as displayed, after its orientation is applied, and square in displayed pixels. A candidate takes one region.',
        body: zodToJsonSchema(cropRegion),
      },
      validatorCompiler: () => (value: unknown) => {
        const parsed = cropRegion.safeParse(value);
        return parsed.success
          ? { value: parsed.data }
          : { error: new Error('Invalid crop region') };
      },
    },
    (request, reply) => {
      const body = cropRegion.safeParse(request.body);
      if (!body.success)
        return reply
          .code(400)
          .type('application/problem+json')
          .send(problem(400, 'invalid-request'));
      allowSilence(reply);
      return run(
        request,
        reply,
        (sources, owner) =>
          sources.crop(
            owner,
            request.params.assetId,
            request.params.candidateId,
            body.data,
            requestContext(request)
          ),
        (result) => outcome(reply, result)
      );
    }
  );
  app.post<{ Params: { assetId: string; candidateId: string } }>(
    '/assets/:assetId/source-candidates/:candidateId/accept',
    mutationOptions,
    (request, reply) => {
      const body = intent.safeParse(request.body);
      if (!body.success)
        return reply
          .code(400)
          .type('application/problem+json')
          .send(problem(400, 'invalid-request'));
      return run(
        request,
        reply,
        (sources, owner) =>
          observeSourceUpload(
            'accept',
            sources.accept(owner, request.params.assetId, request.params.candidateId, {
              ...body.data,
              context: requestContext(request),
            })
          ),
        (result) => outcome(reply, result, acceptanceStatus(result))
      );
    }
  );
  app.get<{ Params: { assetId: string; sourceId: string } }>(
    '/assets/:assetId/sources/:sourceId/original',
    (request, reply) =>
      run(
        request,
        reply,
        (sources, owner) =>
          sources.original(owner, request.params.assetId, request.params.sourceId),
        (result) => {
          if (result.kind === 'unavailable')
            return reply.code(404).type('application/problem+json').send(problem(404, 'not-found'));
          const body = Readable.from(result.bytes);
          const close = () => {
            body.destroy();
            void execution.run(result.close(), request.headers).catch(() => undefined);
          };
          reply.raw.once('close', close);
          reply.raw.once('finish', close);
          return reply
            .type(result.facts.mimeType)
            .header('Content-Length', result.facts.byteLength)
            .header(
              'Content-Disposition',
              `attachment; filename="${request.params.sourceId.replace(/[^A-Za-z0-9_-]/g, '_')}.${result.facts.mimeType === 'image/jpeg' ? 'jpg' : result.facts.mimeType.split('/')[1]}"`
            )
            .send(body);
        }
      )
  );
}
