import { z } from 'zod';

const hexColor = z.string().regex(/^#[0-9a-f]{6}$/);
const formats = z.enum(['jpg', 'png', 'webp', 'avif', 'gif']);
/** One rendition job as the worker receives it, over the paths its parent staged. */
export const renditionInput = z
  .object({
    sourceFormat: formats,
    format: formats,
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    framing: z.enum(['proportional', 'contain', 'cover', 'fill']),
    contentWidth: z.number().int().positive(),
    contentHeight: z.number().int().positive(),
    padding: z.union([z.literal('transparent'), hexColor]).optional(),
    gamut: z.enum(['srgb', 'p3', 'rec2020']),
    gamutOperation: z.enum(['keep', 'convert']),
    alphaOperation: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('keep') }).strict(),
      z.object({ kind: z.literal('drop') }).strict(),
      z.object({ kind: z.literal('threshold') }).strict(),
      z.object({ kind: z.literal('composite'), color: hexColor }).strict(),
    ]),
    depthBits: z.union([z.literal(8), z.literal(16)]),
    motion: z.enum(['static', 'animated']),
    profile: z.enum(['sdr-hq-1', 'sdr-hq-2']).optional(),
    sourceFrames: z.number().int().positive(),
    sourceByteLength: z.number().int().positive(),
    sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
    sourcePixels: z.number().int().positive(),
    maxOutputBytes: z.number().int().positive(),
    inputPath: z.string().min(1),
    stagePath: z.string().min(1),
    framesPath: z.string().min(1),
    outputPath: z.string().min(1),
  })
  .strict()
  .refine((value) => value.gamutOperation === 'keep' || value.gamut !== 'rec2020');
export type RenditionInput = z.infer<typeof renditionInput>;

const workerOutcomeSchema = z.union([
  z.object({ limitExceeded: z.literal(true) }).strict(),
  z
    .object({
      facts: z
        .object({
          width: z.number().int().positive(),
          height: z.number().int().positive(),
          format: z.enum(['jpg', 'png', 'webp', 'avif', 'gif']),
          mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif']),
          byteLength: z.number().int().positive(),
          digest: z.string().regex(/^[a-f0-9]{64}$/),
          motion: z.enum(['static', 'animated']),
          range: z.enum(['sdr', 'hdr']).nullable(),
          gamut: z.enum(['srgb', 'p3', 'rec2020']).nullable(),
          depth: z
            .object({ kind: z.literal('single'), bits: z.number().int().min(1).max(32) })
            .strict()
            .nullable(),
          alpha: z.enum(['opaque', 'binary', 'fractional']).nullable(),
          orientation: z.number().int().min(1).max(8),
          animation: z
            .object({
              frames: z.number().int().min(2),
              loop: z.number().int().min(0).max(65535),
              delaysMs: z.array(z.number().int().min(0).max(16777215)),
            })
            .strict()
            .optional(),
        })
        .strict(),
    })
    .strict(),
]);

export type WorkerOutcome = z.infer<typeof workerOutcomeSchema>;
export const parseOutcome = (stdout: Buffer) =>
  workerOutcomeSchema.parse(JSON.parse(stdout.toString('utf8')));
