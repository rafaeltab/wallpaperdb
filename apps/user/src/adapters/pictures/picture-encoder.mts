import sharp, { type Metadata, type Sharp } from 'sharp';
import { z } from 'zod';

class ProfilePictureTooLargeError extends Error {}
class InvalidProfilePictureError extends Error {}
class WebpStructureError extends Error {
  readonly _tag = 'WebpStructureError';
}

interface PictureLimits {
  maxBytes: number;
  maxPixels: number;
  maxDecodedBytes: number;
  policy: {
    output: { width: number; height: number; mimeType: 'image/webp'; colorSpace: 'srgb' };
    maxOutputBytes: number;
    acceptedSourceFormats: readonly string[];
    animation: { available: boolean };
    encoding: { staticQuality: number; animationQuality: number };
  };
}

interface ProcessedPicture {
  bytes: Buffer;
  mimeType: 'image/webp';
  width: number;
  height: number;
}

function animateWebp(
  frames: Buffer[],
  durations: number[],
  loop: number,
  width: number,
  height: number
): Buffer {
  function chunk(type: string, data: Buffer) {
    const result = Buffer.alloc(8 + data.length + (data.length % 2));
    result.write(type, 0, 4, 'ascii');
    result.writeUInt32LE(data.length, 4);
    data.copy(result, 8);
    return result;
  }
  let alpha = false;
  const animation = frames.map((frame, index) => {
    const images: Buffer[] = [];
    for (let offset = 12; offset + 8 <= frame.length; ) {
      const type = frame.toString('ascii', offset, offset + 4);
      const size = frame.readUInt32LE(offset + 4);
      const end = offset + 8 + size + (size % 2);
      if (['ALPH', 'VP8 ', 'VP8L'].includes(type)) images.push(frame.subarray(offset, end));
      if (type === 'ALPH' || (type === 'VP8L' && frame[offset + 12] & 0x10)) alpha = true;
      offset = end;
    }
    const control = Buffer.alloc(16);
    control.writeUIntLE(width - 1, 6, 3);
    control.writeUIntLE(height - 1, 9, 3);
    control.writeUIntLE(durations[index], 12, 3);
    control[15] = 2;
    return chunk('ANMF', Buffer.concat([control, ...images]));
  });
  const extended = Buffer.alloc(10);
  extended[0] = 2 | (alpha ? 0x10 : 0);
  extended.writeUIntLE(width - 1, 4, 3);
  extended.writeUIntLE(height - 1, 7, 3);
  const controls = Buffer.alloc(6);
  controls.writeUInt16LE(loop, 4);
  const body = Buffer.concat([chunk('VP8X', extended), chunk('ANIM', controls), ...animation]);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0);
  header.writeUInt32LE(body.length + 4, 4);
  header.write('WEBP', 8);
  return Buffer.concat([header, body]);
}

interface WebpStructure {
  animated: boolean;
  canonicalChunks: boolean;
  width?: number;
  height?: number;
  durations: number[];
  decoderInput?: Buffer;
}

function invalidWebp(): never {
  throw new WebpStructureError('Invalid WebP structure');
}

function validateWebpEnvelope(input: Buffer): void {
  if (
    input.length < 12 ||
    input.toString('ascii', 8, 12) !== 'WEBP' ||
    input.readUInt32LE(4) + 8 !== input.length
  )
    invalidWebp();
}

/** Strict container admission precedes libvips, including every nested frame. */
function inspectWebp(input: Buffer, limits: PictureLimits): WebpStructure | undefined {
  if (input.toString('ascii', 0, 4) !== 'RIFF') return undefined;
  validateWebpEnvelope(input);
  let canonicalChunks = true;
  let decoderInput: Buffer | undefined;
  function ignoreReserved(data: Buffer, index: number, mask: number) {
    if (!(data[index] & mask)) return;
    canonicalChunks = false;
    decoderInput ??= Buffer.from(input);
    decoderInput[data.byteOffset - input.byteOffset + index] &= ~mask;
  }
  function* chunks(start: number, end: number) {
    let offset = start;
    while (offset + 8 <= end) {
      const size = input.readUInt32LE(offset + 4);
      const next = offset + 8 + size + (size % 2);
      if (next > end || (size % 2 && input[next - 1] !== 0)) invalidWebp();
      yield {
        type: input.toString('ascii', offset, offset + 4),
        data: input.subarray(offset + 8, offset + 8 + size),
      };
      offset = next;
    }
    if (offset !== end) invalidWebp();
  }
  function imageDimensions(data: Buffer, type: string) {
    if (type === 'VP8L') {
      if (data.length < 5 || data[0] !== 0x2f || data[4] & 0xe0) invalidWebp();
      const bits = data.readUInt32LE(1);
      return {
        width: (bits & 0x3fff) + 1,
        height: ((bits >>> 14) & 0x3fff) + 1,
        alpha: Boolean(bits & 0x10000000),
      };
    }
    if (data.length < 10 || data[0] & 1 || data.toString('hex', 3, 6) !== '9d012a') invalidWebp();
    return {
      width: data.readUInt16LE(6) & 0x3fff,
      height: data.readUInt16LE(8) & 0x3fff,
      alpha: false,
    };
  }
  function validateAlphaChunk(alpha: Buffer): void {
    if (alpha.length === 0 || (alpha[0] & 3) > 1 || ((alpha[0] >>> 4) & 3) > 1) invalidWebp();
    ignoreReserved(alpha, 0, 0xc0);
  }
  function image(parts: Array<{ type: string; data: Buffer }>) {
    if (parts.length === 2 && parts[0]?.type === 'ALPH' && parts[1]?.type === 'VP8 ') {
      validateAlphaChunk(parts[0].data);
      return { ...imageDimensions(parts[1].data, 'VP8 '), alpha: true };
    }
    const part = parts[0];
    if (parts.length !== 1 || !part || !['VP8 ', 'VP8L'].includes(part.type)) return invalidWebp();
    return imageDimensions(part.data, part.type);
  }
  function inspectExtendedHeader(header: Buffer | undefined) {
    if (header) {
      if (header.length !== 10) invalidWebp();
      ignoreReserved(header, 0, 0xc1);
      for (let index = 1; index < 4; index++) ignoreReserved(header, index, 0xff);
    }
    const width = header ? header.readUIntLE(4, 3) + 1 : undefined;
    const height = header ? header.readUIntLE(7, 3) + 1 : undefined;
    const animated = Boolean(header && header[0] & 2);
    return { width, height, animated };
  }
  function inspectFrame(data: Buffer, width: number, height: number) {
    ignoreReserved(data, 15, 0xfc);
    const frameWidth = data.readUIntLE(6, 3) + 1;
    const frameHeight = data.readUIntLE(9, 3) + 1;
    const x = data.readUIntLE(0, 3) * 2;
    const y = data.readUIntLE(3, 3) * 2;
    if (x + frameWidth > width || y + frameHeight > height) invalidWebp();
    if (frameWidth * frameHeight > limits.maxPixels)
      throw new WebpStructureError('Picture exceeds the pixel limit');
    const start = data.byteOffset - input.byteOffset + 16;
    const imageParts: Array<{ type: string; data: Buffer }> = [];
    for (const part of chunks(start, start + data.length - 16)) {
      if (['ALPH', 'VP8 ', 'VP8L'].includes(part.type)) {
        if (imageParts.length === 2) invalidWebp();
        imageParts.push(part);
      } else {
        if (['VP8X', 'ICCP', 'ANIM', 'ANMF', 'EXIF', 'XMP '].includes(part.type)) invalidWebp();
        canonicalChunks = false;
      }
    }
    const decoded = image(imageParts);
    if (decoded.width !== frameWidth || decoded.height !== frameHeight) invalidWebp();
    return decoded;
  }
  const top = chunks(12, input.length);
  const first = top.next();
  const header = !first.done && first.value.type === 'VP8X' ? first.value.data : undefined;
  const { width, height, animated } = inspectExtendedHeader(header);
  let seenAnimation = false;
  let seenFrame = false;
  let hasFrameAlpha = false;
  const seen = new Set<string>();
  const still: Array<{ type: string; data: Buffer }> = [];
  const durations: number[] = [];
  function recordChunk(type: string) {
    if (['VP8X', 'ANIM', 'ICCP', 'EXIF', 'XMP ', 'ALPH', 'VP8 ', 'VP8L'].includes(type)) {
      if (seen.has(type)) invalidWebp();
      seen.add(type);
    }
  }
  function readImageAlpha() {
    if (animated) {
      if (!seenAnimation || !durations.length || still.length) invalidWebp();
      return hasFrameAlpha;
    }
    const decoded = image(still);
    if (width && (decoded.width !== width || decoded.height !== height)) invalidWebp();
    return decoded.alpha;
  }
  function readAnimationFrame(data: Buffer) {
    if (!animated || !seenAnimation || data.length < 24 || !width || !height) invalidWebp();
    seenFrame = true;
    const decoded = inspectFrame(data, width, height);
    hasFrameAlpha ||= decoded.alpha;
    durations.push(data.readUIntLE(12, 3));
    if (durations.length * width * height * 4 > limits.maxDecodedBytes)
      throw new WebpStructureError('Picture exceeds the decoded byte limit');
  }
  function readStillOrMetadataChunk(type: string, data: Buffer) {
    if (['VP8 ', 'VP8L', 'ALPH'].includes(type)) {
      if (animated) invalidWebp();
      still.push({ type, data });
    } else {
      canonicalChunks = false;
      if (type === 'ICCP' && (seenFrame || seenAnimation || still.length)) invalidWebp();
    }
  }
  function readTopLevelChunk(type: string, data: Buffer) {
    if (type === 'ANIM' && !animated) {
      canonicalChunks = false;
      return;
    }
    recordChunk(type);
    if (type === 'VP8X') {
      if (data !== header) invalidWebp();
      return;
    }
    if (type === 'ANIM') {
      if (!animated || seenFrame || data.length !== 6) invalidWebp();
      seenAnimation = true;
    } else if (type === 'ANMF') {
      readAnimationFrame(data);
    } else {
      readStillOrMetadataChunk(type, data);
    }
  }
  for (let chunk = first; !chunk.done; chunk = top.next()) {
    readTopLevelChunk(chunk.value.type, chunk.value.data);
  }
  validateWebpFeatureFlags(header, readImageAlpha(), seen);
  return { animated, canonicalChunks, width, height, durations, decoderInput };
}

function validateWebpFeatureFlags(
  header: Buffer | undefined,
  hasAlpha: boolean,
  seen: ReadonlySet<string>
): void {
  if (
    header &&
    (Boolean(header[0] & 0x10) !== hasAlpha ||
      Boolean(header[0] & 0x20) !== seen.has('ICCP') ||
      Boolean(header[0] & 8) !== seen.has('EXIF') ||
      Boolean(header[0] & 4) !== seen.has('XMP '))
  )
    invalidWebp();
}

interface GifStructure {
  animated: boolean;
  loop: number;
  durations: number[];
}
function inspectGif(input: Buffer, limits: PictureLimits): GifStructure | undefined {
  if (!['GIF87a', 'GIF89a'].includes(input.toString('ascii', 0, 6))) return undefined;
  let offset = 6;
  function invalid(): never {
    throw new InvalidProfilePictureError('Picture GIF structure is invalid');
  }
  const take = (size: number) => {
    if (offset + size > input.length) invalid();
    const bytes = input.subarray(offset, offset + size);
    offset += size;
    return bytes;
  };
  const byte = () => {
    if (offset >= input.length) invalid();
    return input[offset++];
  };
  const word = () => take(2).readUInt16LE();
  const blocks = (captureLimit = 0) => {
    const result = Buffer.alloc(captureLimit);
    let length = 0;
    for (let size = byte(); size; size = byte()) {
      if (offset + size > input.length) invalid();
      if (captureLimit) {
        if (length + size > captureLimit) invalid();
        input.copy(result, length, offset, offset + size);
        length += size;
      }
      offset += size;
    }
    return result.subarray(0, length);
  };
  function readLogicalScreen() {
    const width = word();
    const height = word();
    if (!width || !height || width * height > limits.maxPixels)
      throw new InvalidProfilePictureError('Picture exceeds the pixel limit');
    const flags = byte();
    byte();
    const aspect = byte();
    if (aspect !== 0 && aspect !== 49)
      throw new InvalidProfilePictureError('Picture GIF pixel aspect ratio cannot be preserved');
    if (flags & 128) take(3 * (1 << ((flags & 7) + 1)));
    return { width, height };
  }
  const { width, height } = readLogicalScreen();
  let repetitions: number | undefined;
  let delay = 0;
  const durations: number[] = [];
  function readGraphicControl() {
    if (byte() !== 4) invalid();
    const control = byte();
    if (control & 0xe2 || ((control >>> 2) & 7) > 3)
      throw new InvalidProfilePictureError('Picture GIF frame controls cannot be preserved');
    delay = word();
    byte();
    if (byte() !== 0) invalid();
  }
  function readApplicationExtension() {
    const application = take(byte()).toString('ascii');
    const hasLoopControl = ['NETSCAPE2.0', 'ANIMEXTS1.0'].includes(application);
    const data = blocks(hasLoopControl ? 3 : 0);
    if (hasLoopControl) {
      if (data.length !== 3 || data[0] !== 1) invalid();
      repetitions = data.readUInt16LE(1);
      if (repetitions === 65535)
        throw new InvalidProfilePictureError('Picture GIF loop count cannot be preserved as WebP');
    } else if (application === 'ICCRGBG1012')
      throw new InvalidProfilePictureError('Picture GIF color interpretation is unsupported');
  }
  function readExtension() {
    const label = byte();
    if (label === 0xf9) readGraphicControl();
    else if (label === 0xff) readApplicationExtension();
    else if (label === 1)
      throw new InvalidProfilePictureError('Picture GIF text frames cannot be preserved');
    else blocks();
  }
  function readFrame() {
    const x = word();
    const y = word();
    const frameWidth = word();
    const frameHeight = word();
    const frameFlags = byte();
    if (
      !frameWidth ||
      !frameHeight ||
      x + frameWidth > width ||
      y + frameHeight > height ||
      frameFlags & 0x18
    )
      invalid();
    if (frameFlags & 128) take(3 * (1 << ((frameFlags & 7) + 1)));
    const minimum = byte();
    if (minimum < 2 || minimum > 8) invalid();
    blocks();
    durations.push(delay <= 1 ? 100 : delay * 10);
    delay = 0;
    if (durations.length * width * height * 4 > limits.maxDecodedBytes)
      throw new InvalidProfilePictureError('Picture exceeds the decoded byte limit');
  }
  function finishGif(): GifStructure {
    if (!durations.length || offset !== input.length) invalid();
    return {
      animated: durations.length > 1 || repetitions !== undefined,
      loop: repetitions === undefined ? 1 : repetitions === 0 ? 0 : repetitions + 1,
      durations,
    };
  }
  for (;;) {
    const marker = byte();
    if (marker === 0x3b) return finishGif();
    if (marker === 0x21) readExtension();
    else if (marker === 0x2c) readFrame();
    else invalid();
  }
}

function hasJpegGainMapDeclaration(marker: number, payload: Buffer): boolean {
  if (marker === 0xe2) {
    const isoHeader = Buffer.from('urn:iso:std:iso:ts:21496:-1\0');
    return (
      payload.subarray(0, 4).equals(Buffer.from('MPF\0')) ||
      payload.subarray(0, isoHeader.length).equals(isoHeader)
    );
  }
  if (marker !== 0xe1) return false;
  const xmp = ['http://ns.adobe.com/xap/1.0/\0', 'http://ns.adobe.com/xmp/extension/\0'].some(
    (header) => payload.subarray(0, header.length).equals(Buffer.from(header))
  );
  if (!xmp) return false;
  return /xmlns(?::[\w.-]+)?\s*=\s*(['"])(?:http:\/\/ns\.adobe\.com\/hdr-gain-map\/1\.0\/|urn:com:apple:photo:2020:aux:hdrgainmap)\1/.test(
    payload.toString('utf8')
  );
}

function isStandaloneJpegMarker(marker: number): boolean {
  return marker === 0 || marker === 1 || (marker >= 0xd0 && marker <= 0xd7);
}

function readJpegSegmentEnd(input: Buffer, marker: number, offset: number): number {
  if (marker === 0xd8 || offset + 2 > input.length)
    throw new InvalidProfilePictureError('Picture could not be decoded');
  const length = input.readUInt16BE(offset);
  if (length < 2 || length > input.length - offset)
    throw new InvalidProfilePictureError('Picture could not be decoded');
  // MPF and gain-map APP metadata can advertise HDR despite an SDR primary image.
  if (hasJpegGainMapDeclaration(marker, input.subarray(offset + 2, offset + length)))
    throw new InvalidProfilePictureError('Picture color interpretation is unsupported');
  return offset + length;
}

function validateJpegSource(input: Buffer): void {
  if (!input.subarray(0, 2).equals(Buffer.from([0xff, 0xd8]))) return;
  let offset = 2;
  while (offset < input.length) {
    offset = input.indexOf(0xff, offset);
    if (offset === -1) break;
    offset++;
    while (input[offset] === 0xff) offset++;
    const marker = input[offset++];
    if (marker === 0xd9) {
      if (offset !== input.length)
        throw new InvalidProfilePictureError('Picture could not be decoded');
      return;
    }
    if (isStandaloneJpegMarker(marker)) continue;
    offset = readJpegSegmentEnd(input, marker, offset);
  }
  throw new InvalidProfilePictureError('Picture could not be decoded');
}

function readPngChunk(input: Buffer, offset: number): { type: string; nextOffset: number } {
  const length = input.readUInt32BE(offset);
  if (length > input.length - offset - 12)
    throw new InvalidProfilePictureError('Picture could not be decoded');
  return {
    type: input.toString('ascii', offset + 4, offset + 8),
    nextOffset: offset + length + 12,
  };
}

function validatePngSource(input: Buffer): void {
  if (!input.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return;
  for (let offset = 8; offset + 12 <= input.length; ) {
    const chunk = readPngChunk(input, offset);
    if (chunk.type === 'acTL')
      throw new InvalidProfilePictureError('Animated pictures are not accepted');
    // The native decoder does not expose cICP interpretation, including PQ/HLG.
    // Reject these sources rather than infer SDR from RGB16 sample metadata.
    if (chunk.type === 'cICP')
      throw new InvalidProfilePictureError('Picture color interpretation is unsupported');
    if (chunk.type === 'IEND') break;
    offset = chunk.nextOffset;
  }
}

function validateEncodedPicture(input: Buffer, limits: PictureLimits): void {
  if (input.length > limits.maxBytes)
    throw new ProfilePictureTooLargeError('Picture exceeds the upload byte limit');
  if (!hasSupportedSignature(input))
    throw new InvalidProfilePictureError('Only JPEG, PNG, WebP, and GIF pictures are accepted');

  validateJpegSource(input);
  validatePngSource(input);
}

function hasSupportedSignature(input: Buffer): boolean {
  const signature = input.subarray(0, 8).toString('hex');
  if (signature.startsWith('ffd8ff')) return true;
  if (['GIF87a', 'GIF89a'].includes(input.toString('ascii', 0, 6))) return true;
  if (signature === '89504e470d0a1a0a') return true;
  return input.toString('ascii', 0, 4) === 'RIFF' && input.toString('ascii', 8, 12) === 'WEBP';
}

function validateSourceFormat(metadata: Metadata): void {
  if (!['jpeg', 'png', 'webp', 'gif'].includes(metadata.format ?? ''))
    throw new InvalidProfilePictureError('Only JPEG, PNG, WebP, and GIF pictures are accepted');
}

function decodedByteCount(metadata: Metadata, pixels: number): number {
  const bytesPerSample =
    metadata.depth === 'double'
      ? 8
      : ['float', 'int', 'uint'].includes(metadata.depth ?? '')
        ? 4
        : ['ushort', 'short'].includes(metadata.depth ?? '')
          ? 2
          : 1;
  return pixels * (metadata.channels ?? 4) * bytesPerSample;
}

function validatePictureMetadata(metadata: Metadata, limits: PictureLimits): void {
  validateSourceFormat(metadata);
  if (!limits.policy.acceptedSourceFormats.includes(`image/${metadata.format}`))
    throw new InvalidProfilePictureError('Picture format is unavailable');
  validatePictureColor(metadata);
  const pixels = Number(metadata.width) * Number(metadata.pageHeight ?? metadata.height);
  const totalPixels = pixels * (metadata.pages ?? 1);
  if (!(pixels > 0) || pixels > limits.maxPixels)
    throw new InvalidProfilePictureError('Picture exceeds the pixel limit');
  const composedBytes =
    metadata.format === 'gif' || (metadata.pages ?? 1) > 1 ? totalPixels * 4 : 0;
  if (Math.max(decodedByteCount(metadata, totalPixels), composedBytes) > limits.maxDecodedBytes)
    throw new InvalidProfilePictureError('Picture exceeds the decoded byte limit');
}

function validatePictureColor(metadata: Metadata): void {
  if (
    !['srgb', 'rgb', 'rgb16', 'b-w', 'grey16', 'cmyk'].includes(metadata.space ?? '') ||
    ['float', 'double'].includes(metadata.depth ?? '')
  )
    throw new InvalidProfilePictureError('Picture color interpretation is unsupported');
}

function hasRetainedMetadata(metadata: Metadata): boolean {
  return Boolean(
    metadata.orientation !== undefined ||
      metadata.exif ||
      metadata.xmp ||
      metadata.icc ||
      metadata.iptc
  );
}

function isCanonical(
  metadata: Metadata,
  limits: PictureLimits,
  structure: WebpStructure | undefined
): boolean {
  const output = limits.policy.output;
  if (
    metadata.format !== 'webp' ||
    metadata.width !== output.width ||
    (metadata.pageHeight ?? metadata.height) !== output.height ||
    metadata.space !== 'srgb' ||
    metadata.depth !== 'uchar' ||
    hasRetainedMetadata(metadata)
  )
    return false;
  return Boolean(
    structure?.canonicalChunks && structure.durations.every((duration) => duration > 10)
  );
}

function validateAnimationControls(metadata: Metadata): void {
  if (metadata.orientation !== undefined)
    throw new InvalidProfilePictureError(
      'Animated picture orientation cannot be normalized. Process the source in the editor.'
    );
  if (
    !Number.isInteger(metadata.loop ?? 1) ||
    (metadata.loop ?? 1) < 0 ||
    (metadata.loop ?? 1) > 65535
  )
    throw new InvalidProfilePictureError('Picture animation controls cannot be preserved');
}

async function encodeAnimatedPicture(
  decoder: Sharp,
  metadata: Metadata,
  limits: PictureLimits,
  durations: readonly number[] | undefined,
  gifLoop: number | undefined
): Promise<Buffer> {
  validateAnimationControls(metadata);
  const width = Number(metadata.width);
  const height = Number(metadata.pageHeight ?? metadata.height);
  const pages = metadata.pages ?? 1;
  const target = limits.policy.output;
  if (target.width * target.height * pages * 4 > limits.maxDecodedBytes)
    throw new InvalidProfilePictureError('Picture exceeds the decoded byte limit');
  const decoded = await decoder
    .clone()
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .timeout({ seconds: 10 })
    .toBuffer();
  const frames: Buffer[] = [];
  // libvips resizes a vertical page stack across frame edges. Isolate each composed frame.
  for (let page = 0; page < pages; page++) {
    const start = page * width * height * 4;
    frames.push(
      await sharp(decoded.subarray(start, start + width * height * 4), {
        raw: { width, height, channels: 4 },
      })
        .resize(target.width, target.height, { fit: 'cover' })
        .webp({ quality: limits.policy.encoding.animationQuality })
        .timeout({ seconds: 10 })
        .toBuffer()
    );
  }
  return animateWebp(
    frames,
    durations?.map((duration) => (duration <= 10 ? 100 : duration)) ?? [],
    gifLoop ?? metadata.loop ?? 1,
    target.width,
    target.height
  );
}

function pictureProcessingError(error: unknown): Error {
  if (error instanceof InvalidProfilePictureError || error instanceof ProfilePictureTooLargeError)
    return error;
  if (error instanceof Error && /pixel limit|decoded byte limit/i.test(error.message)) {
    return new InvalidProfilePictureError(
      /decoded byte/.test(error.message)
        ? 'Picture exceeds the decoded byte limit'
        : 'Picture exceeds the pixel limit'
    );
  }
  return new InvalidProfilePictureError('Picture could not be decoded', { cause: error });
}

function validateFrameTiming(durations: readonly number[] | undefined, pages: number): void {
  if (
    !durations ||
    durations.length !== pages ||
    durations.some((duration) => !Number.isInteger(duration) || duration < 0 || duration > 0xffffff)
  )
    throw new InvalidProfilePictureError('Picture frame timing is invalid');
}

function resolveAnimationPlan(
  structure: WebpStructure | undefined,
  gif: GifStructure | undefined,
  metadata: Metadata,
  limits: PictureLimits
) {
  const animated = structure?.animated ?? gif?.animated ?? false;
  if (animated && !limits.policy.animation.available)
    throw new InvalidProfilePictureError('Animated pictures are not accepted');
  const durations = gif?.durations ?? metadata.delay;
  if (animated) validateFrameTiming(durations, metadata.pages ?? 1);
  return { animated, durations };
}

function validateOutputSize(bytes: Buffer, limits: PictureLimits): void {
  if (bytes.length > limits.policy.maxOutputBytes)
    throw new ProfilePictureTooLargeError('Picture exceeds the processed output byte limit');
}

async function processProfilePicture(
  input: Buffer,
  limits: PictureLimits
): Promise<ProcessedPicture> {
  validateEncodedPicture(input, limits);
  try {
    const structure = inspectWebp(input, limits);
    const gif = inspectGif(input, limits);
    const decoder = sharp(structure?.decoderInput ?? input, {
      // Sharp counts the frame stack; metadata validation bounds each frame separately.
      limitInputPixels: Math.max(limits.maxPixels, Math.floor(limits.maxDecodedBytes / 4)),
      failOn: 'warning',
      sequentialRead: true,
      animated: true,
    });
    const metadata = await decoder.metadata();
    validatePictureMetadata(metadata, limits);
    const { animated, durations } = resolveAnimationPlan(structure, gif, metadata, limits);
    if (isCanonical(metadata, limits, structure)) {
      await decoder.clone().raw().timeout({ seconds: 10 }).toBuffer();
      validateOutputSize(input, limits);
      return {
        bytes: input,
        mimeType: 'image/webp',
        width: limits.policy.output.width,
        height: limits.policy.output.height,
      };
    }
    let output: Buffer;
    if (animated) {
      output = await encodeAnimatedPicture(decoder, metadata, limits, durations, gif?.loop);
    } else {
      output = await decoder
        .rotate()
        .resize(limits.policy.output.width, limits.policy.output.height, { fit: 'cover' })
        .toColourspace('srgb')
        .webp({ quality: limits.policy.encoding.staticQuality })
        .timeout({ seconds: 10 })
        .toBuffer();
    }
    validateOutputSize(output, limits);
    const normalized = inspectWebp(output, limits);
    if (animated && !normalized?.animated)
      throw new InvalidProfilePictureError(
        'This animation cannot be preserved by the picture encoder'
      );
    return {
      bytes: output,
      mimeType: 'image/webp',
      width: limits.policy.output.width,
      height: limits.policy.output.height,
    };
  } catch (error) {
    throw pictureProcessingError(error);
  }
}

// The child owns libvips and receives only bounded bytes and validated limits.
const limitsSchema = z.object({
  maxBytes: z.number().int().positive(),
  maxPixels: z.number().int().positive(),
  maxDecodedBytes: z.number().int().positive(),
  policy: z.object({
    output: z.object({
      width: z.number().int().positive(),
      height: z.number().int().positive(),
      mimeType: z.literal('image/webp'),
      colorSpace: z.literal('srgb'),
    }),
    maxOutputBytes: z.number().int().positive(),
    acceptedSourceFormats: z.array(z.string()),
    animation: z.object({ available: z.boolean() }),
    encoding: z.object({
      staticQuality: z.number().int().min(1).max(100),
      animationQuality: z.number().int().min(1).max(100),
    }),
  }),
});
try {
  const limits = limitsSchema.parse(JSON.parse(process.argv[2] ?? 'null'));
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > limits.maxBytes)
      throw new ProfilePictureTooLargeError('Picture exceeds the upload byte limit');
    chunks.push(chunk);
  }
  const picture = await processProfilePicture(Buffer.concat(chunks), limits);
  process.stdout.write(
    JSON.stringify({
      _tag: 'Processed',
      picture: { ...picture, bytes: picture.bytes.toString('base64') },
    })
  );
} catch (cause) {
  if (cause instanceof InvalidProfilePictureError || cause instanceof ProfilePictureTooLargeError) {
    process.stdout.write(
      JSON.stringify({
        _tag: 'Rejected',
        reason:
          cause instanceof ProfilePictureTooLargeError ? 'picture-too-large' : 'invalid-picture',
        message: cause.message,
      })
    );
  } else {
    process.stderr.write('Picture encoder failed');
    process.exitCode = 1;
  }
}
