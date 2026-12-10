import { Readable } from 'node:stream';
import { Effect } from 'effect';
import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  normalizeRenditionRequest,
  renditionSelectors,
  Sources,
  type RenditionRead,
  type Rendition,
} from '../capabilities/sources/index.js';
import type { SourceExecution } from './sources.js';

/** Temporary storage or persistence failures are normally brief; the hint stays bounded. */
const retryAfterSeconds = 5;
const assetId = /^[A-Za-z0-9_-]{1,64}$/;
const problems = {
  400: ['invalid-rendition-request', 'Invalid Rendition request'],
  404: ['asset-not-found', 'Asset not found'],
  422: ['unsupported-rendition', 'Unsupported Rendition'],
  503: ['processing-unavailable', 'Processing unavailable'],
} as const;
function problem(reply: FastifyReply, status: keyof typeof problems, detail: string) {
  const [name, title] = problems[status];
  if (status === 503) reply.header('Retry-After', retryAfterSeconds);
  return reply
    .code(status)
    .type('application/problem+json')
    .header('Cache-Control', 'no-store')
    .send({
      type: `https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/${name}.md`,
      title,
      status,
      detail,
    });
}
/** Percent-encoding keeps the opaque validator within the entity-tag character set. */
const entityTag = (validator: string) => `"${encodeURIComponent(validator)}"`;
function validator(tag: string): string | undefined {
  try {
    return decodeURIComponent(tag);
  } catch {
    return undefined;
  }
}
/** Weak comparison: an If-None-Match `W/` prefix does not change the opaque tag. */
function knownValidators(header: string | undefined): RenditionRead['knownValidators'] {
  if (header === undefined) return undefined;
  if (header.trim() === '*') return 'any';
  return [...header.matchAll(/(?:W\/)?"([\x21\x23-\x7e\x80-\xff]*)"/g)].flatMap(([, tag]) => {
    const decoded = validator(tag ?? '');
    return decoded === undefined ? [] : [decoded];
  });
}
/** Revalidation headers shared by full and not-modified responses. */
function validated(reply: FastifyReply, rendition: Rendition) {
  reply.header('Cache-Control', 'no-cache');
  if (rendition.validator !== undefined) reply.header('ETag', entityTag(rendition.validator));
  return reply;
}
function describe(reply: FastifyReply, id: string, rendition: Rendition) {
  validated(reply, rendition)
    .type(rendition.mimeType)
    .header('Content-Disposition', `inline; filename="${id}.${rendition.extension}"`);
  if (rendition.byteLength !== undefined) reply.header('Content-Length', rendition.byteLength);
  return reply;
}
const selectorSchema = {
  type: 'object',
  properties: {
    w: { type: 'string', description: 'Width alias: positive integer, preserve or inherit.' },
    width: { type: 'string', description: 'Positive integer, preserve or inherit (default).' },
    h: { type: 'string', description: 'Height alias: positive integer, preserve or inherit.' },
    height: { type: 'string', description: 'Positive integer, preserve or inherit (default).' },
    format: { type: 'string', enum: [...renditionSelectors.format] },
    fit: { type: 'string', enum: [...renditionSelectors.fit] },
    padding: {
      type: 'string',
      description: 'Contain only: #rrggbb (encode # as %23), rgb(r,g,b) or transparent.',
    },
    motion: { type: 'string', enum: [...renditionSelectors.motion] },
    range: { type: 'string', enum: [...renditionSelectors.range] },
    gamut: { type: 'string', enum: [...renditionSelectors.gamut] },
    depth: {
      type: 'string',
      enum: ['preserve', 'inherit', ...renditionSelectors.depth.map(String)],
    },
    transparency: {
      type: 'string',
      description: 'preserve (default), inherit, coerce, #rrggbb or rgb(r,g,b).',
    },
  },
  additionalProperties: false,
};
const problemResponse = (description: string) => ({
  description,
  content: { 'application/problem+json': { schema: { $ref: 'ProblemDetails#' } } },
});

/** Public delivery of exact Source bytes at the stable Asset URL. Lifecycle and the
 * selected Rendition are decided before validators, and only then are bytes opened. */
export function registerRenditionRoutes(app: FastifyInstance, execution: SourceExecution) {
  app.route<{ Params: { assetId: string } }>({
    method: ['GET', 'HEAD'],
    url: '/assets/:assetId',
    schema: {
      tags: ['Renditions'],
      security: [],
      summary: 'Deliver an Asset Rendition',
      description:
        'Serves exact Source bytes, including their metadata, when the complete request is proven by ' +
        'recorded facts. Omitted dimensions, format, motion, range, gamut and transparency select ' +
        'inherit/preserve defaults; omitted fit selects no automatic mode and omitted depth a suitable ' +
        'depth. Responses use no-cache with strong representation-specific ETags.',
      querystring: selectorSchema,
      response: {
        200: { description: 'Exact Source bytes', content: { 'image/*': { schema: {} } } },
        304: { description: 'The current Rendition matches If-None-Match' },
        400: problemResponse('Malformed, duplicate, conflicting or unknown selectors'),
        404: problemResponse('The Asset is unavailable'),
        422: problemResponse('No exact Source proves the complete request'),
        503: problemResponse('Delivery is temporarily unavailable; retry after Retry-After'),
      },
    },
    // The shared normalizer owns selector parsing; AJV must not coerce or strip values.
    validatorCompiler: () => (value: unknown) => ({ value }),
    handler: async (request, reply) => {
      const parsed = normalizeRenditionRequest(request.query as Readonly<Record<string, unknown>>);
      if (parsed.kind === 'invalid') return problem(reply, 400, parsed.reason);
      const id = request.params.assetId;
      if (!assetId.test(id)) return problem(reply, 404, 'This Asset is not available.');
      const head = request.method === 'HEAD';
      const controller = new AbortController();
      const abort = () => controller.abort();
      reply.raw.once('close', abort);
      const result = await execution
        .run(
          Sources.use((sources) =>
            sources.deliver(id, parsed.request, {
              bytes: !head,
              ...(request.headers['if-none-match'] !== undefined
                ? { knownValidators: knownValidators(request.headers['if-none-match']) }
                : {}),
            })
          ).pipe(
            Effect.catchTag('SourceFailure', () => Effect.succeed({ kind: 'failed' as const }))
          ),
          request.headers,
          controller.signal
        )
        .finally(() => reply.raw.off('close', abort));
      switch (result.kind) {
        case 'failed':
          return problem(reply, 503, 'Asset delivery is temporarily unavailable. Try again.');
        case 'unavailable':
          return problem(reply, 404, 'This Asset is not available.');
        case 'unsupported':
          return problem(reply, 422, 'No exact Source satisfies this complete request.');
        case 'not-modified':
          return validated(reply.code(304), result.rendition).send();
        case 'rendition': {
          describe(reply, id, result.rendition);
          if (!result.body) return reply.send();
          const body = result.body;
          const stream = Readable.from(body.bytes);
          const close = () => {
            stream.destroy();
            void execution.run(body.close(), request.headers).catch(() => undefined);
          };
          reply.raw.once('close', close);
          return reply.send(stream);
        }
      }
    },
  });
}
