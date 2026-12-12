import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { rename, unlink } from 'node:fs/promises';
import { once } from 'node:events';
import { finished, pipeline } from 'node:stream/promises';
import sharp, { type Metadata } from 'sharp';
import { z } from 'zod';
import {
  centeredPadding,
  composite16,
  convertSrgbPadding,
  pad16BitCanvas,
  type Padding16,
  readEncodingSignalsFile,
  readPngCicpFile,
  replacePngIccTransform,
  stripPngMetadataTransform,
  wrapTiff16,
} from '../native/index.js';
import { inspectSharpFacts } from '../native/sharp-facts.js';

const hexColor = z.string().regex(/^#[0-9a-f]{6}$/);
const input = z
  .object({
    sourceFormat: z.enum(['jpg', 'png', 'webp']),
    format: z.enum(['jpg', 'png', 'webp', 'avif', 'gif']),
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
    sourceByteLength: z.number().int().positive(),
    sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
    sourcePixels: z.number().int().positive(),
    maxOutputBytes: z.number().int().positive(),
    inputPath: z.string().min(1),
    stagePath: z.string().min(1),
    outputPath: z.string().min(1),
  })
  .strict()
  .refine((value) => value.gamutOperation === 'keep' || value.gamut !== 'rec2020')
  .parse(JSON.parse(process.argv[2] ?? 'null'));

const sharpFormats = {
  jpg: 'jpeg',
  png: 'png',
  webp: 'webp',
  avif: 'heif',
  gif: 'gif',
} as const;
const mimeByFormat = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
  gif: 'image/gif',
} as const;
const convertGamut = input.gamutOperation === 'convert';
const compositeColor =
  input.alphaOperation.kind === 'composite' ? input.alphaOperation.color : undefined;

async function streamSourceToFile(): Promise<boolean> {
  const hash = createHash('sha256');
  const writer = createWriteStream(input.inputPath, { flags: 'wx' });
  let length = 0;
  try {
    for await (const chunk of process.stdin) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      length += buf.length;
      if (length > input.sourceByteLength) {
        writer.destroy();
        return false;
      }
      hash.update(buf);
      if (!writer.write(buf)) await once(writer, 'drain');
    }
    writer.end();
    await finished(writer);
    return length === input.sourceByteLength && hash.digest('hex') === input.sourceDigest;
  } catch {
    writer.destroy();
    return false;
  }
}

function encodeFormat(transformer: sharp.Sharp) {
  switch (input.format) {
    case 'jpg':
      return transformer.jpeg({ quality: 90, progressive: true });
    case 'png':
      return transformer.png({ compressionLevel: 6 });
    case 'webp':
      return transformer.webp({ quality: 90 });
    case 'avif':
      // Higher efforts took over 20 s for smooth 8K content in the rendition measurement.
      return transformer.avif({ quality: 60, effort: 1 });
    case 'gif':
      // gifsave makes alpha binary: below 50 percent is transparent, otherwise opaque.
      return transformer.gif();
  }
}

const openOptions = {
  sequentialRead: true,
  failOn: 'warning',
  limitInputPixels: input.sourcePixels,
} as const;
const canvasOptions = { failOn: 'warning', limitInputPixels: input.width * input.height } as const;
let basePath = input.inputPath;
let dropAlphaInPipeline = false;

function sourceBase() {
  const base = sharp(basePath, openOptions).rotate();
  return dropAlphaInPipeline ? base.removeAlpha() : base;
}

function displayedSize(sourceMeta: Metadata) {
  const w = Number(sourceMeta.width);
  const h = Number(sourceMeta.height);
  return Number(sourceMeta.orientation) >= 5 ? { width: h, height: w } : { width: w, height: h };
}

function resizes(sourceMeta: Metadata) {
  const displayed = displayedSize(sourceMeta);
  return input.contentWidth !== displayed.width || input.contentHeight !== displayed.height;
}

/** Resizing premultiplies alpha, so alpha is dropped before resizing to keep the underlying
 * color channels; a bounded transient stage holds the alpha-free Source. */
async function prepareSource(sourceMeta: Metadata) {
  if (input.alphaOperation.kind !== 'drop' || !sourceMeta.hasAlpha) return;
  if (!resizes(sourceMeta)) {
    dropAlphaInPipeline = true;
    return;
  }
  await sharp(input.inputPath, openOptions)
    .rotate()
    .removeAlpha()
    .keepIccProfile()
    .png({ compressionLevel: 1 })
    .toFile(input.stagePath);
  basePath = input.stagePath;
}

function resizedContent(sourceMeta: Metadata) {
  const base = sourceBase();
  return resizes(sourceMeta)
    ? base.resize(input.contentWidth, input.contentHeight, { fit: 'fill' })
    : base;
}

function framedContent(sourceMeta: Metadata) {
  if (input.framing === 'cover')
    return sourceBase().resize(input.width, input.height, { fit: 'cover', position: 'centre' });
  if (input.framing === 'fill')
    return sourceBase().resize(input.width, input.height, { fit: 'fill' });
  return resizedContent(sourceMeta);
}

type Padding = NonNullable<typeof input.padding>;
interface Content {
  readonly image: sharp.Sharp;
  readonly grey: boolean;
  readonly sixteen: boolean;
}

/** Kept encodings take sRGB colors converted into the output primaries; converted pipelines
 * composite in their sRGB working space before the output transform. */
function pipelineColor(hex: string, max: 255 | 65535) {
  return convertSrgbPadding(hex, convertGamut ? 'srgb' : input.gamut, max);
}

function chromatic(color: Padding | undefined) {
  if (color === undefined || color === 'transparent') return false;
  const [r, g, b] = pipelineColor(color, 65535);
  return r !== g || g !== b;
}

function color16(hex: string, grey: boolean) {
  const [r, g, b] = convertSrgbPadding(hex, input.gamut, 65535);
  return grey ? ([r] as const) : ([r, g, b] as const);
}

function padding16(padding: Padding, grey: boolean): Padding16 {
  if (padding === 'transparent') return { color: grey ? [0] : [0, 0, 0], alpha: 0 };
  return { color: color16(padding, grey), alpha: 65535 };
}

async function rawSamples16(image: sharp.Sharp, space: 'grey16' | 'rgb16') {
  const { data, info } = await image
    .keepIccProfile()
    .toColourspace(space)
    .raw({ depth: 'ushort' })
    .toBuffer({ resolveWithObject: true });
  return { info, pixels: new Uint16Array(data.buffer, data.byteOffset, data.byteLength / 2) };
}

/** libvips widens 8-bit RGB samples and background colors to 16 bits inexactly, and
 * color-manages profiled samples whose interpretation changes, so 8-bit RGB samples widen here
 * by 257. Grey samples widen exactly. */
async function samples16(content: Content) {
  if (content.sixteen || content.grey)
    return rawSamples16(content.image, content.grey ? 'grey16' : 'rgb16');
  const { data, info } = await content.image
    .keepIccProfile()
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });
  const pixels = new Uint16Array(data.length);
  for (let i = 0; i < data.length; i++) pixels[i] = (data[i] ?? 0) * 257;
  return { info, pixels };
}

/** 16-bit outputs composite and pad at full precision on raw samples, never through 8-bit
 * background colors, in the Source encoding. */
async function buildRaw16(content: Content, sourceMeta: Metadata): Promise<Content> {
  const raw = await samples16(content);
  let channels = raw.info.channels as 1 | 2 | 3 | 4;
  let pixels = raw.pixels;
  const colorChannels = content.grey ? 1 : 3;
  if (compositeColor && channels > colorChannels) {
    pixels = composite16(pixels, channels as 2 | 4, color16(compositeColor, content.grey));
    channels = colorChannels;
  }
  if (input.framing === 'contain' && input.padding !== undefined)
    ({ channels, pixels } = pad16BitCanvas({
      src: pixels,
      srcChannels: channels,
      contentWidth: input.contentWidth,
      contentHeight: input.contentHeight,
      width: input.width,
      height: input.height,
      padding: padding16(input.padding, content.grey),
    }));
  const tiff = wrapTiff16(input.width, input.height, channels, pixels, sourceMeta.icc);
  return { image: sharp(tiff, canvasOptions).keepIccProfile(), grey: content.grey, sixteen: true };
}

async function promoteGrey(content: Content): Promise<Content> {
  const promoted = await content.image
    .toColourspace('srgb')
    .keepIccProfile()
    .png({ compressionLevel: 0 })
    .toBuffer();
  return { image: sharp(promoted, canvasOptions), grey: false, sixteen: false };
}

function rgb(hex: string) {
  const [r, g, b] = pipelineColor(hex, 255);
  return { r, g, b };
}

function composite8(content: Content): Content {
  if (!compositeColor) return content;
  return { ...content, image: content.image.flatten({ background: rgb(compositeColor) }) };
}

function contain8(content: Content, padding: Padding): Content {
  const pad = centeredPadding(input.width, input.height, input.contentWidth, input.contentHeight);
  const transparent = padding === 'transparent';
  const background = transparent ? { r: 0, g: 0, b: 0, alpha: 0 } : { ...rgb(padding), alpha: 1 };
  const composited = composite8(content).image;
  const image = transparent ? composited.ensureAlpha(1) : composited;
  return { ...content, image: image.extend({ ...pad, background }) };
}

const isGrey = (meta: Metadata) => meta.space === 'b-w' || String(meta.space) === 'grey16';

/** 16-bit Sources reach 8-bit outputs already narrowed by reduceToEightBits. Without an
 * explicit interpretation libvips saves grey samples as RGB. */
function outputSpace(content: Content) {
  if (input.depthBits === 16) return content.grey ? 'grey16' : 'rgb16';
  return content.grey && !convertGamut ? 'b-w' : undefined;
}

function finish(content: Content) {
  const space = outputSpace(content);
  const transformer = space ? content.image.toColourspace(space) : content.image;
  return encodeFormat(
    convertGamut ? transformer.withIccProfile(input.gamut) : transformer.keepIccProfile()
  );
}

function framePadding() {
  if (input.framing !== 'contain') return undefined;
  if (input.padding === undefined) throw new Error('Contain framing requires padding');
  return input.padding;
}

function sourceContent(sourceMeta: Metadata, padding: Padding | undefined): Content {
  return {
    image: padding === undefined ? framedContent(sourceMeta) : resizedContent(sourceMeta),
    grey: isGrey(sourceMeta),
    sixteen: sourceMeta.depth === 'ushort',
  };
}

async function buildPipeline(sourceMeta: Metadata) {
  await prepareSource(sourceMeta);
  const padding = framePadding();
  const chromaticColors = chromatic(padding) || chromatic(compositeColor);
  const content = sourceContent(sourceMeta, padding);
  if (input.depthBits === 16 && (!content.sixteen || padding !== undefined || compositeColor))
    return finish(
      await buildRaw16({ ...content, grey: content.grey && !chromaticColors }, sourceMeta)
    );
  const promoted = content.grey && chromaticColors ? await promoteGrey(content) : content;
  return finish(padding === undefined ? composite8(promoted) : contain8(promoted, padding));
}

async function encodeBounded(sourceMeta: Metadata, preserveCicp: Buffer | undefined) {
  const transformer = await buildPipeline(sourceMeta);
  const source =
    input.format === 'png'
      ? transformer.pipe(stripPngMetadataTransform(preserveCicp))
      : transformer;
  const writer = createWriteStream(input.outputPath, { flags: 'wx' });
  const hash = createHash('sha256');
  let byteLength = 0;
  try {
    for await (const chunk of source) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      byteLength += buf.length;
      if (byteLength > input.maxOutputBytes) {
        transformer.destroy();
        source.destroy();
        writer.destroy();
        return { limitExceeded: true as const };
      }
      hash.update(buf);
      if (!writer.write(buf)) await once(writer, 'drain');
    }
    writer.end();
    await finished(writer);
    return { limitExceeded: false as const, byteLength, digest: hash.digest('hex') };
  } catch (error) {
    transformer.destroy();
    source.destroy();
    writer.destroy();
    throw error;
  }
}

const matchesEncoding = (outMeta: Metadata) =>
  outMeta.format === sharpFormats[input.format] &&
  (input.format !== 'avif' || outMeta.compression === 'av1') &&
  (outMeta.pages ?? 1) === 1;

function assertValidOutputMetadata(outMeta: Metadata) {
  const upright = outMeta.orientation === undefined || outMeta.orientation === 1;
  const clean = !outMeta.exif && !outMeta.xmp && !outMeta.iptc;
  const matched =
    matchesEncoding(outMeta) &&
    Boolean(outMeta.channels) &&
    outMeta.width === input.width &&
    outMeta.height === input.height;
  if (!upright || !clean || !matched) throw new Error('Output verification failed');
}

async function inspectOutput(byteLength: number, digest: string) {
  const options = { failOn: 'warning', limitInputPixels: input.width * input.height } as const;
  const outMeta = await sharp(input.outputPath, options).metadata();
  assertValidOutputMetadata(outMeta);
  const signals = await readEncodingSignalsFile(input.format, input.outputPath, byteLength);
  const classified = await inspectSharpFacts(input.outputPath, outMeta, signals, options);
  return {
    width: input.width,
    height: input.height,
    format: input.format,
    mimeType: mimeByFormat[input.format],
    byteLength,
    digest,
    motion: 'static' as const,
    ...classified,
    orientation: outMeta.orientation ?? 1,
  };
}

const removeStaged = () =>
  Promise.all(
    [input.inputPath, input.stagePath].map((path) => unlink(path).catch(() => undefined))
  );

const srgbCicp = Buffer.from([1, 13, 0, 1]);

interface SourceCicp {
  readonly preserve?: Buffer;
  readonly substitute?: boolean;
  readonly unsupported?: boolean;
}

/** A PNG cICP chunk takes precedence over its ICC profile, but libvips reads only the profile.
 * PNG-to-PNG saves that keep the Source encoding restore the chunk. Other paths replace any
 * profile beside the full-range sRGB declaration, the only one intake admits, with the
 * built-in sRGB profile, and reject other declarations. */
async function sourceCicp(sourceMeta: Metadata): Promise<SourceCicp> {
  if (input.sourceFormat !== 'png') return {};
  const cicp = await readPngCicpFile(input.inputPath, input.sourceByteLength);
  if (input.format === 'png' && !convertGamut) return cicp ? { preserve: cicp } : {};
  if (!cicp) return {};
  if (!cicp.equals(srgbCicp)) return { unsupported: true };
  return sourceMeta.icc ? { substitute: true } : {};
}

async function builtInSrgbProfile() {
  const tagged = await sharp({ create: { width: 1, height: 1, channels: 3, background: '#000' } })
    .withIccProfile('srgb')
    .png()
    .toBuffer();
  const { icc } = await sharp(tagged).metadata();
  if (!icc) throw new Error('Missing built-in profile');
  return icc;
}

/** Rewrites the staged Source in place with the sRGB profile its cICP declares. */
async function substituteSrgbProfile() {
  await pipeline(
    createReadStream(input.inputPath),
    replacePngIccTransform(await builtInSrgbProfile()),
    createWriteStream(input.stagePath, { flags: 'wx' })
  );
  await rename(input.stagePath, input.inputPath);
}

/** libvips color-manages 16-bit samples that carry a profile when it narrows them to 8 bits,
 * which shifts their values, so 8-bit outputs start from an upright 8-bit stage carrying the
 * Source profile unchanged. */
async function reduceToEightBits(sourceMeta: Metadata) {
  const grey = isGrey(sourceMeta);
  const { data, info } = await sharp(input.inputPath, openOptions)
    .rotate()
    .keepIccProfile()
    .toColourspace(grey ? 'grey16' : 'rgb16')
    .raw({ depth: 'ushort' })
    .toBuffer({ resolveWithObject: true });
  const samples = new Uint16Array(data.buffer, data.byteOffset, data.byteLength / 2);
  const eight = Buffer.alloc(samples.length);
  for (let i = 0; i < samples.length; i++) eight[i] = Math.round((samples[i] ?? 0) / 257);
  const { width, height, channels } = info;
  const raw = sharp(eight, { raw: { width, height, channels } });
  // PNG saves of 1- or 2-channel raw samples otherwise expand them to RGB.
  const png = (grey ? raw.toColourspace('b-w') : raw).png({ compressionLevel: 1 });
  const target = createWriteStream(input.stagePath, { flags: 'wx' });
  if (sourceMeta.icc) await pipeline(png, replacePngIccTransform(sourceMeta.icc), target);
  else await pipeline(png, target);
  await rename(input.stagePath, input.inputPath);
}

const hasRgbProfile = (meta: Metadata) =>
  meta.icc !== undefined && meta.icc.toString('ascii', 16, 20) !== 'GRAY';

/** libvips drops an RGB profile from a grey save and color-manages grey samples it turns into
 * RGB, so grey samples beside an RGB profile start from an upright RGB stage carrying the
 * same samples and profile. */
async function expandProfiledGrey(sourceMeta: Metadata) {
  const space = sourceMeta.depth === 'ushort' ? 'rgb16' : 'srgb';
  await sharp(input.inputPath, openOptions)
    .rotate()
    .keepIccProfile()
    .pipelineColourspace(space)
    .toColourspace(space)
    .png({ compressionLevel: 1 })
    .toFile(input.stagePath);
  await rename(input.stagePath, input.inputPath);
}

/** The bytes match the qualified Source format and frame count; ICC gamut conversion is only
 * faithful for 8-bit samples. */
const supportedSource = (sourceMeta: Metadata) =>
  sourceMeta.format === sharpFormats[input.sourceFormat] &&
  (sourceMeta.pages ?? 1) === 1 &&
  !(convertGamut && sourceMeta.depth === 'ushort');

try {
  const valid = await streamSourceToFile();
  if (!valid) {
    await removeStaged();
    process.exit(2);
  }
  const readMeta = () =>
    sharp(input.inputPath, { failOn: 'warning', limitInputPixels: input.sourcePixels }).metadata();
  let sourceMeta = await readMeta();
  const cicp = await sourceCicp(sourceMeta);
  if (!supportedSource(sourceMeta) || cicp.unsupported) {
    await removeStaged();
    process.exit(3);
  }
  if (cicp.substitute) {
    await substituteSrgbProfile();
    sourceMeta = await readMeta();
  }
  if (isGrey(sourceMeta) && hasRgbProfile(sourceMeta)) {
    await expandProfiledGrey(sourceMeta);
    sourceMeta = await readMeta();
  }
  if (sourceMeta.depth === 'ushort' && input.depthBits === 8) {
    await reduceToEightBits(sourceMeta);
    sourceMeta = await readMeta();
  }
  const encoded = await encodeBounded(sourceMeta, cicp.preserve);
  await removeStaged();
  if (encoded.limitExceeded) {
    await unlink(input.outputPath).catch(() => undefined);
    process.stdout.write(JSON.stringify({ limitExceeded: true }));
  } else {
    const facts = await inspectOutput(encoded.byteLength, encoded.digest);
    process.stdout.write(JSON.stringify({ facts }));
  }
} catch {
  await removeStaged();
  await unlink(input.outputPath).catch(() => undefined);
  process.exit(1);
}
