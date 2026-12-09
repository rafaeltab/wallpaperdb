import { crc32 } from 'node:zlib';

class EncodedPolicyError extends Error {
  readonly _tag = 'EncodedPolicyError';
}

/** Container declarations matter even when a decoder exposes only an SDR primary. */
export function checkEncodedPolicy(bytes: Buffer, picture: boolean): void {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    checkJpegPolicy(bytes);
    return;
  }
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    checkPngPolicy(bytes);
    return;
  }
  if (
    picture &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP'
  ) {
    checkWebpPolicy(bytes);
  }
}

function invalid(): never {
  throw new EncodedPolicyError('invalid-image');
}

function unsupported(): never {
  throw new EncodedPolicyError('unsupported-source-model');
}

function isStandaloneJpegMarker(marker: number | undefined): boolean {
  return marker === 0 || marker === 1 || (marker !== undefined && marker >= 0xd0 && marker <= 0xd7);
}

function checkJpegPolicy(bytes: Buffer): void {
  const isoGainMapHeader = Buffer.from('urn:iso:std:iso:ts:21496:-1\0');
  const xmpPayloads: Buffer[] = [];
  function readSegmentEnd(marker: number | undefined, offset: number): number {
    if (marker === 0xd8 || offset + 2 > bytes.length) invalid();
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) invalid();
    const data = bytes.subarray(offset + 2, offset + length);
    if (
      marker === 0xe2 &&
      (data.subarray(0, 4).equals(Buffer.from('MPF\0')) ||
        data.subarray(0, isoGainMapHeader.length).equals(isoGainMapHeader))
    )
      unsupported();
    if (marker === 0xe1) {
      if (hasGainMapXmpDeclaration(data)) unsupported();
      xmpPayloads.push(data);
    }
    return offset + length;
  }
  let offset = 2;
  while (offset < bytes.length) {
    offset = bytes.indexOf(0xff, offset);
    if (offset < 0) break;
    while (bytes[++offset] === 0xff) {
      /* marker padding */
    }
    const marker = bytes[offset++];
    if (marker === 0xd9) {
      if (offset !== bytes.length) invalid();
      if (hasExtendedGainMapDeclaration(xmpPayloads)) unsupported();
      return;
    }
    if (isStandaloneJpegMarker(marker)) continue;
    offset = readSegmentEnd(marker, offset);
  }
  invalid();
}

function checkPngCicp(bytes: Buffer, offset: number, size: number): void {
  if (size !== 4) invalid();
  if (
    crc32(bytes.subarray(offset + 4, offset + 8 + size)) !== bytes.readUInt32BE(offset + 8 + size)
  )
    invalid();
  // Only the established full-range sRGB declaration is supported.
  // https://www.w3.org/TR/png-3/#11cICP
  if (!bytes.subarray(offset + 8, offset + 12).equals(Buffer.from([1, 13, 0, 1]))) unsupported();
}

function checkPngPolicy(bytes: Buffer): void {
  let offset = 8;
  let seenCicp = false;
  let seenImage = false;
  while (offset + 12 <= bytes.length) {
    const size = bytes.readUInt32BE(offset);
    if (size > bytes.length - offset - 12) invalid();
    const kind = bytes.toString('ascii', offset + 4, offset + 8);
    if (kind === 'acTL') unsupported();
    if (kind === 'PLTE' || kind === 'IDAT') seenImage = true;
    if (kind === 'cICP') {
      if (seenCicp || seenImage) invalid();
      checkPngCicp(bytes, offset, size);
      seenCicp = true;
    }
    offset += size + 12;
    if (kind === 'IEND') {
      if (offset !== bytes.length) invalid();
      return;
    }
  }
  invalid();
}

function checkWebpControlChunk(bytes: Buffer, kind: string, payload: number, size: number): void {
  if (
    kind === 'VP8X' &&
    (size !== 10 ||
      (bytes.readUInt8(payload) & ~0x12) !== 0 ||
      bytes[payload + 1] !== 0 ||
      bytes[payload + 2] !== 0 ||
      bytes[payload + 3] !== 0)
  )
    throw new EncodedPolicyError('noncanonical-picture');
  if (kind === 'ANIM' && size !== 6) invalid();
}

function checkWebpPolicy(bytes: Buffer): void {
  if (bytes.readUInt32LE(4) !== bytes.length - 8) invalid();
  const chunks = (start: number, end: number, frame: boolean) => {
    let offset = start;
    while (offset + 8 <= end) {
      const kind = bytes.toString('ascii', offset, offset + 4);
      const size = bytes.readUInt32LE(offset + 4);
      const payload = offset + 8;
      const next = payload + size + (size % 2);
      if (next > end) invalid();
      const allowed = frame
        ? ['VP8 ', 'VP8L', 'ALPH']
        : ['VP8X', 'VP8 ', 'VP8L', 'ALPH', 'ANIM', 'ANMF'];
      if (!allowed.includes(kind)) throw new EncodedPolicyError('noncanonical-picture');
      checkWebpControlChunk(bytes, kind, payload, size);
      if (kind === 'ANMF') {
        if (size < 16 || (bytes.readUInt8(payload + 15) & ~3) !== 0) invalid();
        chunks(payload + 16, payload + size, true);
      }
      offset = next;
    }
    if (offset !== end) invalid();
  };
  chunks(12, bytes.length, false);
}

interface XmpFragment {
  length: number;
  offset: number;
  data: Buffer;
}

function hasExtendedGainMapDeclaration(payloads: Buffer[]): boolean {
  const header = Buffer.from('http://ns.adobe.com/xmp/extension/\0');
  const packets = new Map<string, XmpFragment[]>();
  for (const payload of payloads) {
    if (payload.length <= header.length + 40 || !payload.subarray(0, header.length).equals(header))
      continue;
    const guid = payload.subarray(header.length, header.length + 32).toString('hex');
    const fragment = {
      length: payload.readUInt32BE(header.length + 32),
      offset: payload.readUInt32BE(header.length + 36),
      data: payload.subarray(header.length + 40),
    };
    const fragments = packets.get(guid) ?? [];
    fragments.push(fragment);
    packets.set(guid, fragments);
  }
  for (const fragments of packets.values()) {
    const packet = reconstructXmp(fragments);
    if (packet && hasGainMapNamespace(packet)) return true;
  }
  return false;
}

function reconstructXmp(fragments: XmpFragment[]): Buffer | undefined {
  fragments.sort((a, b) => a.offset - b.offset);
  const length = fragments[0]?.length;
  let offset = 0;
  for (const fragment of fragments) {
    if (fragment.length !== length || fragment.offset !== offset) return undefined;
    offset += fragment.data.length;
  }
  if (offset !== length) return undefined;
  // Allocate only the verified sum of actual payload bytes, never a claimed packet size.
  return Buffer.concat(
    fragments.map((fragment) => fragment.data),
    offset
  );
}

/** Ordinary EXIF text is not a model declaration. Inspect only identified XMP packets. */
function hasGainMapXmpDeclaration(payload: Buffer): boolean {
  const xmp = ['http://ns.adobe.com/xap/1.0/\0', 'http://ns.adobe.com/xmp/extension/\0'].some(
    (header) => payload.subarray(0, header.length).equals(Buffer.from(header))
  );
  if (!xmp) return false;
  return hasGainMapNamespace(payload);
}

function hasGainMapNamespace(payload: Buffer): boolean {
  // XML separators are ASCII; even Unicode whitespace can be a valid prefix character.
  const declarations = payload
    .toString('utf8')
    .matchAll(/xmlns(?::[^ \t\r\n"'<>:=/]+)?\s*=\s*(['"])([^'"]*)\1/g);
  for (const declaration of declarations) {
    const namespace = normalizeNamespaceCharacters(declaration[2] ?? '');
    if (
      [
        'http://ns.adobe.com/hdr-gain-map/1.0/',
        'http://ns.apple.com/HDRGainMap/1.0/',
        'urn:com:apple:photo:2020:aux:hdrgainmap',
      ].includes(namespace)
    )
      return true;
  }
  return false;
}

function normalizeNamespaceCharacters(value: string): string {
  return value.replace(/&#(x[\da-fA-F]+|\d+);/g, (reference, digits: string) => {
    const code = Number(digits.startsWith('x') ? `0${digits}` : digits);
    // Only ASCII characters can form the recognized namespace URIs.
    return code < 128 ? String.fromCharCode(code) : reference;
  });
}
