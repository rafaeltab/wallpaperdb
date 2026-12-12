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
const dimension = (axis: 'Width' | 'Height', alias: boolean) => ({
  type: 'string',
  description: `${axis}${alias ? ' (alias; never combine with the long name)' : ''}: a positive integer, preserve (the Default Source's displayed ${axis.toLowerCase()}) or inherit (default: derived from the one selected Source). See the sizing table.`,
  examples: ['1920', 'preserve', 'inherit'],
});
const selectorSchema = {
  type: 'object',
  properties: {
    w: dimension('Width', true),
    width: dimension('Width', false),
    h: dimension('Height', true),
    height: dimension('Height', false),
    format: {
      type: 'string',
      enum: [...renditionSelectors.format],
      default: 'preserve',
      description:
        'Output format; preserve (default) follows the Default Source, inherit the selected Source. Static SDR JPEG, PNG and WebP Sources and the first frame of animated SDR WebP Sources convert to jpg, png, webp, avif or gif; gif outputs are sRGB and 8-bit and use the general output limits. AVIF encodes at effort 1. Animations stay animated only in webp and gif.',
      examples: ['webp', 'preserve'],
    },
    fit: {
      type: 'string',
      enum: [...renditionSelectors.fit],
      description:
        'No default: omitted fit requires strict proportional sizing and rejects aspect-ratio changes beyond the one-pixel pair correction. inside scales proportionally within bounds without padding; contain pads centered on the exact canvas within Source bounds; cover center-crops; fill stretches. See the sizing table.',
      examples: ['inside', 'contain'],
    },
    padding: {
      type: 'string',
      description:
        'Contain only (400 with any other fit). Defaults to opaque black (#000000) when padding is needed; explicit #rrggbb (encode # as %23 in URLs), rgb(r,g,b) with integer channels 0-255, or transparent. transparent requires an alpha-capable output format and fails 422 for JPEG even with transparency=coerce. Colors other than #000000 and #ffffff are drawn only for outputs whose transfer is known to be the sRGB curve (sRGB or Display-P3 gamut); a contain canvas that needs such padding fails 422 otherwise, including Rec. 2020, while padding that is not drawn (matching aspect ratio) is ignored and exact Source bytes that need no processing are still served.',
      examples: ['#ff8800', 'rgb(255,136,0)', 'transparent'],
    },
    motion: {
      type: 'string',
      enum: [...renditionSelectors.motion],
      default: 'preserve',
      description:
        'preserve (default) follows the Default Source, inherit follows the selected Source. static yields the first fully composed frame of an animation; a static Source can encode as a single-frame GIF. animated requires an animated Source and keeps every composed frame, its delay, the loop count and alpha in webp or gif. It fails 422 for other formats (including AVIF), for delays the encoder would change (WebP rewrites delays of at most 10 ms; GIF stores whole centiseconds up to 655,350 ms), beyond the configured animation limits (10,000 frames and 50,000,000 decoded frame pixels by default), or when every frame is or becomes identical, which the encoders merge into one still.',
      examples: ['static', 'animated'],
    },
    range: {
      type: 'string',
      enum: [...renditionSelectors.range],
      default: 'preserve',
      description:
        'Dynamic range; preserve (default) follows the Default Source, inherit the selected Source. sdr prefers authored SDR Sources, then embedded authored SDR bases, then qualified conversion. Only SDR output is generated, so hdr is served as exact HDR Source bytes and otherwise fails 422.',
      examples: ['sdr'],
    },
    gamut: {
      type: 'string',
      enum: [...renditionSelectors.gamut],
      default: 'preserve',
      description:
        'preserve (default) follows the Default Source, inherit the selected Source. Processed outputs keep the Source gamut or convert 8-bit Display-P3 to sRGB and 8-bit sRGB to Display-P3; other gamut changes, including 16-bit conversions and widening to Rec. 2020, fail 422.',
      examples: ['srgb', 'p3'],
    },
    depth: {
      type: 'string',
      enum: ['preserve', 'inherit', ...renditionSelectors.depth.map(String)],
      description:
        'No default value: omitted chooses a depth the output format supports (16 only for 16-bit PNG Sources delivered as PNG). preserve follows the Default Source and inherit the selected Source. Processed outputs support 8 for every format and 16 for PNG.',
      examples: ['8', '16'],
    },
    transparency: {
      type: 'string',
      default: 'preserve',
      description:
        'preserve (default), inherit, coerce, #rrggbb (encode # as %23) or rgb(r,g,b). coerce keeps alpha where the output supports it, thresholds GIF alpha at 50% and otherwise drops alpha keeping color channels; a background color composites translucent Sources and rejects Source formats without transparency, while opaque images are unchanged.',
      examples: ['coerce', '#ffffff'],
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

const renditionDescription = [
  'Delivers exact Source bytes, a stored Materialized rendition or a generated SDR rendition for the complete request. Lifecycle and Source membership are checked before `If-None-Match`, inspection readiness and processing.',
  '',
  '**Selection.** Every active Source that can satisfy the whole request is eligible; a Source with any unknown fidelity characteristic the request depends on is excluded from transformation. Within the required class (authored SDR, then embedded authored SDR base, then qualified conversion) the smallest adequate displayed area wins. Equal areas prefer exact Source bytes, then an exact stored output, then least processing, then the Default Source, then stable identity. When both axes inherit, the eligible Default Source wins; only when it is ineligible is the largest eligible Source in the class used.',
  '',
  '**Sizing.** Dimensions round half up over exact rationals; a derived zero dimension is unsupported; output never exceeds the supplying Source.',
  '',
  '| Request | Omitted fit | inside | contain | cover | fill |',
  '| --- | --- | --- | --- | --- | --- |',
  '| Both axes inherit | Selected Source size | same | same | same | same |',
  '| One numeric axis, other inherits | Other axis derived proportionally from the selected Source | same | same | same | same |',
  '| preserve on an axis | The Default Source displayed size on that axis; fails 422 when no eligible Source is large enough | as for a numeric axis | as for a numeric axis | as for a numeric axis | as for a numeric axis |',
  '| Two numeric axes, same ratio | Exact pair, allowing an at-most-one-pixel correction toward it | Exact pair | Exact pair (unused padding is ignored) | Exact pair | Exact pair |',
  '| Two numeric axes, other ratio | 422 | Proportional within the pair, no padding | Exact pair, content inside it, centered padding | Exact pair, center crop | Exact pair, stretched |',
  '',
  '**Examples** (Source size, query, result):',
  '',
  '- 3840x2158, `?w=1920&h=1080`: 1920x1080 through the one-pixel correction.',
  '- 3840x2158, `?w=1920`: 1920x1079.',
  '- 3840x2158, `?w=1920&h=1081`: 422, two pixels beyond the proportional result.',
  '- 1920x1079, `?w=1920&h=1080`: 422, correction cannot enlarge.',
  '- 3000x2000, `?w=1920&h=1080`: 422; `&fit=inside` gives 1620x1080; `&fit=contain` gives a 1920x1080 canvas holding 1620x1080 content on opaque black.',
  '- `?w=1280&h=720&fit=contain&padding=%23ff8800`: orange padding (`#` encoded as `%23`).',
  '- `?w=640&format=webp&transparency=coerce`, `?motion=static&format=png`, `?gamut=srgb`.',
  '',
  '**No-op fidelity.** When recorded facts prove the Source already satisfies the complete request (including unused contain padding), its exact bytes are served unchanged, with their metadata, and are exempt from the generated output cap. Generated output normalizes orientation, strips private metadata while keeping color profiles, and must fit the configurable 64 MiB encoded output cap before any success header.',
  '',
  '**Stored renditions.** A stored Materialized rendition of an active Source is served when its verified actual facts match direct Source processing, or processed as a qualified input for static, opaque, 8-bit sRGB SDR Sources within the configured, measured reuse quality gate. Missing, changed or unsuitable stored bytes and stored-input output that cannot be served fall back to another stored input and then the Source. Requests never create stored renditions.',
  '',
  '**Readiness.** Transformations that need supplementary facts still being inspected return 503 `metadata-pending` with `Retry-After`; terminal unreadable facts return 422 `source-uninspectable`; exhausted inspection returns 500 `inspection-failed`. Other ready Sources and provable exact bytes stay available meanwhile.',
  '',
  '**Caching.** Responses use `Cache-Control: no-cache` and strong ETags built from the delivery revision, the selected Source, any stored rendition used and the actual bytes; `If-None-Match` uses weak comparison and accepts `*`. HEAD omits the ETag and Content-Length when they need generation or stored-byte verification, so HEAD can answer 200 where GET then fails 422 for an output over the cap or an animation that collapses. Problems use `Cache-Control: no-store` and never include internal causes.',
].join('\n');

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
      description: renditionDescription,
      querystring: selectorSchema,
      response: {
        200: {
          description: 'Exact Source, stored Materialized or generated SDR Rendition bytes',
          content: { 'image/*': { schema: {} } },
        },
        304: { description: 'The current Rendition matches If-None-Match' },
        400: problemResponse(
          'Malformed, duplicate, conflicting or unknown selectors, both aliases on one axis, or padding without fit=contain (invalid-rendition-request)'
        ),
        404: problemResponse('The Asset is unavailable (asset-not-found)'),
        422: problemResponse(
          'No eligible Source satisfies the complete request, including colored padding on outputs without a known sRGB transfer, Rec. 2020 or 16-bit gamut changes, animations beyond the animation limits or collapsed to one still (unsupported-rendition); generated output exceeds the encoded output cap (output-limit-exceeded); or required Source facts are terminally unreadable (source-uninspectable)'
        ),
        500: problemResponse(
          'Supplementary inspection exhausted its retries (inspection-failed), or processing failed in a way retrying cannot fix (processing-failed); no Retry-After'
        ),
        503: problemResponse(
          'Supplementary inspection is pending (metadata-pending), or a deadline, capacity limit, shutdown or dependency outage temporarily prevented delivery (processing-unavailable); retry after Retry-After',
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
