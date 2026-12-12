import type { IncomingHttpHeaders } from 'node:http';
import { Readable } from 'node:stream';
import { Effect } from 'effect';
import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  normalizeRenditionRequest,
  renditionSelectors,
  Sources,
  type RenditionOutcome,
  type RenditionRead,
  type Rendition,
} from '../capabilities/sources/index.js';
import type { SourceExecution } from './sources.js';

/** Temporary storage or persistence failures are normally brief; the hint stays bounded. */
const retryAfterSeconds = 5;
const assetId = /^[A-Za-z0-9_-]{1,64}$/;
const problems = {
  'invalid-rendition-request': { status: 400, title: 'Invalid Rendition request' },
  'asset-not-found': { status: 404, title: 'Asset not found' },
  'unsupported-rendition': { status: 422, title: 'Unsupported Rendition' },
  'output-limit-exceeded': { status: 422, title: 'Output limit exceeded' },
  'source-uninspectable': { status: 422, title: 'Source uninspectable' },
  'inspection-failed': { status: 500, title: 'Inspection failed' },
  'processing-failed': { status: 500, title: 'Processing failed' },
  'metadata-pending': { status: 503, title: 'Metadata pending' },
  'processing-unavailable': { status: 503, title: 'Processing unavailable' },
} as const;
type ProblemName = keyof typeof problems;

function problem(reply: FastifyReply, name: ProblemName, detail: string, retryAfter?: number) {
  const { status, title } = problems[name];
  if (retryAfter !== undefined) reply.header('Retry-After', String(retryAfter));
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
    format: {
      type: 'string',
      enum: [...renditionSelectors.format],
      description:
        'Output format. Static SDR JPEG, PNG and WebP Sources and the first frame of animated SDR WebP Sources convert to jpg, png, webp, avif or gif; gif outputs are sRGB and 8-bit. Animations stay animated only in webp and gif.',
    },
    fit: {
      type: 'string',
      enum: [...renditionSelectors.fit],
      description:
        'Omitted rejects aspect-ratio changes (beyond 1-px pair correction). inside scales proportionally within bounds without padding; contain pads centered on the exact canvas within Source bounds; cover center-crops; fill stretches.',
    },
    padding: {
      type: 'string',
      description:
        'Contain only: defaults to opaque black (#000000) when padding is needed, or explicit #rrggbb (encode # as %23), rgb(r,g,b), or transparent (requires an alpha-capable output format; fails 422 for JPEG even with transparency=coerce). Colors other than #000000 and #ffffff are drawn only for outputs whose transfer is known to be the sRGB curve (sRGB or Display-P3 gamut); a contain canvas that needs such padding fails 422 otherwise, including Rec. 2020, while padding that is not drawn (matching aspect ratio) is ignored.',
    },
    motion: {
      type: 'string',
      enum: [...renditionSelectors.motion],
      description:
        'preserve (default) follows the Default Source, inherit follows the selected Source. static yields the first fully composed frame of an animation; a static Source can encode as a single-frame GIF. animated requires an animated Source and keeps every composed frame, its delay, the loop count and alpha in webp or gif. It fails 422 for other formats (including AVIF), for delays the encoder would change (WebP rewrites delays of at most 10 ms; GIF stores whole centiseconds up to 655,350 ms), beyond the configured animation frame and frame-pixel limits, or when every frame is or becomes identical, which the encoders merge into one still.',
    },
    range: { type: 'string', enum: [...renditionSelectors.range] },
    gamut: {
      type: 'string',
      enum: [...renditionSelectors.gamut],
      description:
        'Processed outputs keep the Source gamut or convert 8-bit Display-P3 to sRGB and 8-bit sRGB to Display-P3; other gamut changes, including 16-bit conversions and widening to Rec. 2020, fail 422.',
    },
    depth: {
      type: 'string',
      enum: ['preserve', 'inherit', ...renditionSelectors.depth.map(String)],
      description:
        'Omitted chooses a depth the output format supports (16 only for 16-bit PNG Sources delivered as PNG). Processed outputs support 8 for every format and 16 for PNG.',
    },
    transparency: {
      type: 'string',
      description:
        'preserve (default), inherit, coerce, #rrggbb or rgb(r,g,b). coerce keeps alpha where the output supports it, thresholds GIF alpha at 50% and otherwise drops alpha keeping color channels; a background color composites translucent Sources and rejects Source formats without transparency, while opaque images are unchanged.',
    },
  },
  additionalProperties: false,
};
const problemResponse = (description: string, retry = false) => ({
  description,
  ...(retry ? { headers: { 'Retry-After': { type: 'integer', minimum: 1 } } } : {}),
  content: { 'application/problem+json': { schema: { $ref: 'ProblemDetails#' } } },
});

const staticProblemOutcomes = {
  failed: [
    'processing-unavailable',
    'Asset delivery is temporarily unavailable. Try again.',
    retryAfterSeconds,
  ],
  'processing-failed': [
    'processing-failed',
    'This Rendition could not be produced from the stored bytes and facts.',
    undefined,
  ],
  'source-uninspectable': [
    'source-uninspectable',
    'Required Source facts could not be inspected for this Rendition.',
    undefined,
  ],
  'inspection-failed': [
    'inspection-failed',
    'Supplementary inspection failed for this Rendition.',
    undefined,
  ],
  'output-limit-exceeded': [
    'output-limit-exceeded',
    'The generated Rendition exceeds the configured encoded output limit.',
    undefined,
  ],
  unavailable: ['asset-not-found', 'This Asset is not available.', undefined],
  unsupported: [
    'unsupported-rendition',
    'No active Source satisfies this complete Rendition request.',
    undefined,
  ],
} as const satisfies Record<string, readonly [ProblemName, string, number | undefined]>;

function respondRendition(
  reply: FastifyReply,
  id: string,
  result: { readonly kind: 'failed' | 'processing-failed' } | RenditionOutcome,
  headers: IncomingHttpHeaders,
  execution: SourceExecution,
  aborted: boolean
) {
  if (result.kind === 'metadata-pending')
    return problem(
      reply,
      'metadata-pending',
      'Supplementary inspection is still pending for this Rendition. Try again.',
      result.retryAfterSeconds
    );
  if (result.kind === 'not-modified') return validated(reply.code(304), result.rendition).send();
  if (result.kind !== 'rendition') {
    const [name, detail, retry] = staticProblemOutcomes[result.kind];
    return problem(reply, name, detail, retry);
  }
  describe(reply, id, result.rendition);
  if (!result.body) return reply.send();
  const body = result.body;
  let closed = false;
  const closeBody = () => {
    if (closed) return;
    closed = true;
    void execution.run(body.close(), headers).catch(() => undefined);
  };
  if (aborted || reply.raw.destroyed || reply.raw.closed) {
    closeBody();
    return reply;
  }
  const stream = Readable.from(body.bytes);
  const close = () => {
    stream.destroy();
    closeBody();
  };
  reply.raw.once('close', close);
  stream.once('close', closeBody);
  stream.once('error', closeBody);
  return reply.send(stream);
}

/** Public delivery of exact Source bytes and qualified proportional SDR Renditions at the
 * stable Asset URL. Lifecycle and membership precede validators and processing. */
export function registerRenditionRoutes(app: FastifyInstance, execution: SourceExecution) {
  app.route<{ Params: { assetId: string } }>({
    method: ['GET', 'HEAD'],
    url: '/assets/:assetId',
    schema: {
      tags: ['Renditions'],
      security: [],
      summary: 'Deliver an Asset Rendition',
      description:
        'Resolves the complete request across active Sources before ranking eligible inputs: authored SDR ' +
        'precedes embedded authored SDR base then qualified conversion, followed by smallest adequate displayed ' +
        'area (or eligible Default / largest eligible Source within the required class when both axes inherit) ' +
        'with exact Source bytes, least processing and stable identity tie-breaks. Serves exact Source bytes ' +
        '(including their metadata) when recorded facts prove the complete request (including unused contain ' +
        'padding), or a qualified SDR rendition (static JPEG, PNG or WebP Sources and first frames of animated ' +
        'WebP Sources converted to JPEG, PNG, WebP, AVIF or GIF, and animated WebP Sources kept animated in WebP or ' +
        'GIF with their composed frames, delays and loop count, with qualified gamut, depth and transparency ' +
        'changes) with omitted fit or explicit inside, contain, ' +
        'cover or fill (normalizing orientation, stripping private metadata while keeping color profiles, and ' +
        'enforcing the configurable 64 MiB encoded output cap before headers). Omitted dimensions inherit from ' +
        'one selected Source; omitted format, motion, range, gamut and transparency preserve the Default Source; ' +
        'omitted fit requires strict proportional sizing with half-up rounding and at-most-one-pixel correction ' +
        'toward an explicit pair without enlargement. Explicit inside scales proportionally within bounds without ' +
        'padding; contain produces the exact centered padded canvas within supplying Source bounds (default ' +
        'opaque black preserving Source alpha, explicit sRGB color converted to an sRGB or Display-P3 output ' +
        'gamut and failing 422 for other outputs such as Rec. 2020 unless it is black or white, or transparent ' +
        'introducing alpha on alpha-capable formats and failing 422 for JPEG even with transparency=coerce); ' +
        'cover center-crops; fill stretches. A stored Materialized rendition of an active Source answers the ' +
        'request when its verified actual facts match direct Source processing, or serves as a qualified ' +
        'processing input; missing or unsuitable stored bytes fall back to another input and then the Source. ' +
        'Responses use Cache-Control: no-cache and strong representation-specific ETags naming any stored ' +
        'rendition used (HEAD omits values requiring generation or stored-byte verification).',
      querystring: selectorSchema,
      response: {
        200: {
          description: 'Exact Source, stored Materialized or generated SDR Rendition bytes',
          content: { 'image/*': { schema: {} } },
        },
        304: { description: 'The current Rendition matches If-None-Match' },
        400: problemResponse('Malformed, duplicate, conflicting or unknown selectors'),
        404: problemResponse('The Asset is unavailable'),
        422: problemResponse(
          'Unsupported Rendition (unsupported-rendition), generated output exceeds cap (output-limit-exceeded), or terminal unreadable Source facts (source-uninspectable)'
        ),
        500: problemResponse('Supplementary inspection exhausted its retries (inspection-failed)'),
        503: problemResponse(
          'Supplementary inspection is pending (metadata-pending) or delivery is temporarily unavailable (processing-unavailable); retry after Retry-After',
          true
        ),
      },
    },
    // The shared normalizer owns selector parsing; AJV must not coerce or strip values.
    validatorCompiler: () => (value: unknown) => ({ value }),
    handler: async (request, reply) => {
      const parsed = normalizeRenditionRequest(request.query as Readonly<Record<string, unknown>>);
      if (parsed.kind === 'invalid')
        return problem(reply, 'invalid-rendition-request', parsed.reason);
      const id = request.params.assetId;
      if (!assetId.test(id))
        return problem(reply, 'asset-not-found', 'This Asset is not available.');
      const controller = new AbortController();
      const abort = () => controller.abort();
      reply.raw.once('close', abort);
      const result = await execution
        .run(
          Sources.use((sources) =>
            sources.deliver(id, parsed.request, {
              bytes: request.method !== 'HEAD',
              ...(request.headers['if-none-match'] !== undefined
                ? { knownValidators: knownValidators(request.headers['if-none-match']) }
                : {}),
            })
          ).pipe(
            Effect.catchTag('SourceFailure', (failure) =>
              Effect.succeed({
                kind: failure.persistent ? ('processing-failed' as const) : ('failed' as const),
              })
            )
          ),
          request.headers,
          controller.signal
        )
        .finally(() => reply.raw.off('close', abort));
      return respondRendition(
        reply,
        id,
        result,
        request.headers,
        execution,
        controller.signal.aborted
      );
    },
  });
}
