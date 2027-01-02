import { readFileSync } from 'node:fs';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { type GainMapRejection, readGainMapJpeg } from '../src/adapters/image/index.js';
import { functionalDetailTests } from './helpers/tags.js';

const fixture = (name: string) => readFileSync(`./test/fixtures/gain-map/gainmap-${name}.jpg`);

function rejection(bytes: Buffer): GainMapRejection | 'accepted' {
  try {
    readGainMapJpeg(bytes);
    return 'accepted';
  } catch (cause) {
    if (cause instanceof Error && 'reason' in cause) return cause.reason as GainMapRejection;
    throw cause;
  }
}

/** A copy with the last occurrence of one ASCII run replaced by another of the same length. */
function replaced(bytes: Buffer, from: string, to: string): Buffer {
  expect(to).toHaveLength(from.length);
  const at = bytes.lastIndexOf(from, undefined, 'latin1');
  expect(at).toBeGreaterThan(0);
  const copy = Buffer.from(bytes);
  copy.write(to, at, 'latin1');
  return copy;
}

/** A copy with one more segment at the start of the gain-map image, and the Multi-Picture
 * index updated to the map's new size. In these files the second entry's size is 70 bytes
 * into the index. */
function withMapSegment(bytes: Buffer, marker: number, payload: Buffer): Buffer {
  const read = readGainMapJpeg(bytes);
  if (!read) throw new TypeError('not a gain-map JPEG');
  const header = Buffer.from([0xff, marker, 0, 0]);
  header.writeUInt16BE(payload.length + 2, 2);
  const map = Buffer.concat([read.map.subarray(0, 2), header, payload, read.map.subarray(2)]);
  const copy = Buffer.concat([read.base, map]);
  const size = copy.indexOf('MPF\0', 0, 'latin1') + 4 + 70;
  expect(copy.readUInt32BE(size)).toBe(read.map.length);
  copy.writeUInt32BE(map.length, size);
  return copy;
}

const ultraHdrXmp = (max: string, extra = 'hdrgm:OffsetSDR="0" hdrgm:OffsetHDR="0"') =>
  Buffer.from(
    `http://ns.adobe.com/xap/1.0/\0<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" hdrgm:Version="1.0" hdrgm:GainMapMax="${max}" hdrgm:HDRCapacityMax="${max}" ${extra}/></rdf:RDF></x:xmpmeta>`,
    'latin1'
  );

describe('gain-map JPEG container', functionalDetailTests, () => {
  it.each([
    // The ISO file declares an alternate headroom of 5895489/1048576 stops.
    ['android-iso', 'iso', 5895489 / 1048576, 46930, 8407],
    ['android-xmp', 'ultra-hdr', 3.5, 33487, 14092],
    // The newer Apple file declares a linear headroom of 4.532783.
    ['apple-new', 'apple', Math.log2(4.532783), 44821, 6003],
    // The older Apple file's MakerNote gives eight times SDR white.
    ['apple-old', 'apple-maker-note', 3, 44821, 5921],
  ] as const)('reads the %s file as the %s model', (name, family, headroomStops, base, map) => {
    const read = readGainMapJpeg(fixture(name));

    expect(read?.family).toBe(family);
    expect(read?.headroomStops).toBeCloseTo(headroomStops, 6);
    expect(read?.mapChannels).toBe(1);
    expect([read?.base.length, read?.map.length]).toEqual([base, map]);
    // Both parts are complete JPEG images.
    for (const part of [read?.base, read?.map]) {
      expect(part?.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
      expect(part?.subarray(-2)).toEqual(Buffer.from([0xff, 0xd9]));
    }
  });

  it('reads an ordinary JPEG as having no gain map', async () => {
    const plain = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#369' } })
      .jpeg()
      .toBuffer();

    expect(readGainMapJpeg(plain)).toBeUndefined();
    // Bytes after the image that no index accounts for are damage, not a second image.
    expect(rejection(Buffer.concat([plain, plain]))).toBe('invalid-image');
  });

  it.each(['android-iso', 'android-xmp', 'apple-new', 'apple-old'])(
    'rejects the %s file when its gain map is missing or its end is damaged',
    (name) => {
      const bytes = fixture(name);
      const read = readGainMapJpeg(bytes);

      expect(rejection(Buffer.from(read?.base ?? []))).toBe('unsupported-source-model');
      expect(rejection(bytes.subarray(0, bytes.length - 10))).toBe('invalid-image');
      expect(rejection(Buffer.concat([bytes, Buffer.from([0])]))).toBe('invalid-image');
    }
  );

  it('ignores the video of a motion photo only when asked to', () => {
    const photo = fixture('android-xmp');
    const video = Buffer.from('\0\0\0\x18ftypisom PRIVATE-VIDEO', 'latin1');
    const motion = Buffer.concat([photo, video]);

    expect(rejection(motion)).toBe('invalid-image');
    expect(readGainMapJpeg(motion, { ignoreAppendedData: true })).toEqual(readGainMapJpeg(photo));
    // A map that does not end where the index says is still damage.
    const size = motion.indexOf('MPF\0', 0, 'latin1') + 4 + 70;
    motion.writeUInt32BE(motion.readUInt32BE(size) + 1, size);
    expect(() => readGainMapJpeg(motion, { ignoreAppendedData: true })).toThrow('invalid-image');
  });

  it('rejects ISO gain-map data it cannot interpret', () => {
    const bytes = fixture('android-iso');
    const metadata = bytes.indexOf('urn:iso:std:iso:ts:21496:-1\0', 46930, 'latin1') + 28;
    const edited = (offset: number, value: number) => {
      const copy = Buffer.from(bytes);
      copy.writeUInt8(value, metadata + offset);
      return copy;
    };

    // A newer minimum version, a reserved flag, a base above SDR and a zero denominator.
    expect(rejection(edited(1, 1))).toBe('unsupported-source-model');
    expect(rejection(edited(4, 0x41))).toBe('unsupported-source-model');
    expect(rejection(edited(8, 1))).toBe('unsupported-source-model');
    expect(
      rejection(replaced(bytes, '\x00\x59\xf5\x41\x00\x10\x00\x00', '\x00\x59\xf5\x41\0\0\0\0'))
    ).toBe('unsupported-source-model');
  });

  it('rejects Ultra HDR properties it cannot interpret', () => {
    const bytes = fixture('android-xmp');

    for (const [from, to] of [
      ['hdrgm:Version="1.0"', 'hdrgm:Version="2.0"'],
      ['hdrgm:HDRCapacityMax="3.5"', 'hdrgm:HDRCapacityMax="abc"'],
      ['hdrgm:HDRCapacityMax="3.5"', 'hdrgm:HDRCapacityMax="0.0"'],
      ['hdrgm:HDRCapacityMax="3.5"', 'hdrgm:HDRCapacityXxx="3.5"'],
      ['<rdf:li>3.6</rdf:li>', '<rdf:li>-.6</rdf:li>'],
    ] as const)
      expect([from, to, rejection(replaced(bytes, from, to))]).toEqual([
        from,
        to,
        'unsupported-source-model',
      ]);
  });

  it('rejects Apple gain maps whose version or headroom it cannot interpret', () => {
    const newer = fixture('apple-new');
    const older = fixture('apple-old');

    expect(rejection(replaced(newer, '>131072<', '>196608<'))).toBe('unsupported-source-model');
    expect(rejection(replaced(newer, '>4.532783<', '>0.532783<'))).toBe('unsupported-source-model');
    expect(rejection(replaced(newer, 'aux:hdrgainmap<', 'aux:xxxgainmap<'))).toBe(
      'unsupported-source-model'
    );
    // Without the MakerNote the older model has no headroom.
    expect(rejection(replaced(older, 'Apple iOS\0', 'Xpple iOS\0'))).toBe(
      'unsupported-source-model'
    );
  });

  it('accepts two declarations of the same gain and rejects contradictory ones', () => {
    const iso = fixture('android-iso');

    expect(readGainMapJpeg(withMapSegment(iso, 0xe1, ultraHdrXmp('5.622376')))?.family).toBe('iso');
    expect(rejection(withMapSegment(iso, 0xe1, ultraHdrXmp('2.000000')))).toBe(
      'unsupported-source-model'
    );
    // Default XMP offsets (1/64) disagree with the ISO fixture's zero offsets.
    expect(rejection(withMapSegment(iso, 0xe1, ultraHdrXmp('5.622376', '')))).toBe(
      'unsupported-source-model'
    );
    // Non-zero HDRCapacityMin disagrees with the ISO fixture's zero base headroom.
    expect(
      rejection(
        withMapSegment(
          iso,
          0xe1,
          ultraHdrXmp(
            '5.622376',
            'hdrgm:OffsetSDR="0" hdrgm:OffsetHDR="0" hdrgm:HDRCapacityMin="2.0"'
          )
        )
      )
    ).toBe('unsupported-source-model');
    // A truncated ISO segment on the gain-map image alongside Ultra HDR XMP is unusable.
    expect(
      rejection(
        withMapSegment(
          fixture('android-xmp'),
          0xe2,
          Buffer.from('urn:iso:std:iso:ts:21496:-1\0\0\0\0\0', 'latin1')
        )
      )
    ).toBe('unsupported-source-model');
  });

  it('reads the ISO gain of an iPhone photo that states it next to the Apple one', () => {
    const iso = readGainMapJpeg(fixture('android-iso'))?.map.subarray(6, 6 + 28 + 61);
    if (!iso) throw new TypeError('expected gain map');
    expect(iso.toString('latin1', 0, 27)).toBe('urn:iso:std:iso:ts:21496:-1');
    // The ISO file's own headroom is not the one the Apple file states.
    expect(rejection(withMapSegment(fixture('apple-new'), 0xe2, iso))).toBe(
      'unsupported-source-model'
    );

    // As an iPhone 16 Pro Max writes it: one headroom, and a curve that comes close to Apple's.
    const stops = Math.log2(4.532783);
    const iphone = Buffer.from(iso);
    for (const at of [13, 29]) iphone.writeInt32BE(Math.round(stops * 2 ** 20), 28 + at);
    for (const at of [17, 33]) iphone.writeUInt32BE(2 ** 20, 28 + at);
    iphone.writeUInt32BE(637695, 28 + 37);
    iphone.writeUInt32BE(1000000, 28 + 41);
    const read = readGainMapJpeg(withMapSegment(fixture('apple-new'), 0xe2, iphone));
    expect(read).toMatchObject({
      family: 'iso',
      gain: { kind: 'log', gamma: [0.637695, 0.637695, 0.637695] },
    });
    expect(read?.headroomStops).toBeCloseTo(stops, 5);
  });

  it('validates Ultra HDR BaseRenditionIsHDR, per-channel bounds, and offset counts', () => {
    const baseOnly = readGainMapJpeg(fixture('android-iso'));
    if (!baseOnly) throw new TypeError('expected gain map');
    // Strip the ISO metadata segment from the map so only the injected Ultra HDR XMP applies.
    const isoAt = baseOnly.map.indexOf('urn:iso:std:iso:ts:21496:-1\0', 0, 'latin1');
    const cleanMap = Buffer.concat([
      baseOnly.map.subarray(0, isoAt - 4),
      baseOnly.map.subarray(isoAt - 4 + 2 + baseOnly.map.readUInt16BE(isoAt - 2)),
    ]);
    const withCleanXmp = (body: string) => {
      const payload = Buffer.from(
        `http://ns.adobe.com/xap/1.0/\0<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" hdrgm:Version="1.0" hdrgm:HDRCapacityMax="3.5">${body}</rdf:Description></rdf:RDF></x:xmpmeta>`,
        'latin1'
      );
      const header = Buffer.from([0xff, 0xe1, 0, 0]);
      header.writeUInt16BE(payload.length + 2, 2);
      const map = Buffer.concat([cleanMap.subarray(0, 2), header, payload, cleanMap.subarray(2)]);
      const copy = Buffer.concat([baseOnly.base, map]);
      const size = copy.indexOf('MPF\0', 0, 'latin1') + 4 + 70;
      copy.writeUInt32BE(map.length, size);
      return copy;
    };

    const validChannels =
      '<hdrgm:GainMapMin><rdf:Seq><rdf:li>0</rdf:li><rdf:li>1</rdf:li><rdf:li>0</rdf:li></rdf:Seq></hdrgm:GainMapMin>' +
      '<hdrgm:GainMapMax><rdf:Seq><rdf:li>0.5</rdf:li><rdf:li>2</rdf:li><rdf:li>0.5</rdf:li></rdf:Seq></hdrgm:GainMapMax>';
    expect(readGainMapJpeg(withCleanXmp(validChannels))?.family).toBe('ultra-hdr');
    expect(
      readGainMapJpeg(
        withCleanXmp(`${validChannels}<hdrgm:BaseRenditionIsHDR> false </hdrgm:BaseRenditionIsHDR>`)
      )?.family
    ).toBe('ultra-hdr');
    expect(
      rejection(
        withCleanXmp(
          `${validChannels}<hdrgm:BaseRenditionIsHDR>\n  True\n</hdrgm:BaseRenditionIsHDR>`
        )
      )
    ).toBe('unsupported-source-model');
    expect(
      rejection(
        withCleanXmp(`${validChannels}<hdrgm:BaseRenditionIsHDR>1</hdrgm:BaseRenditionIsHDR>`)
      )
    ).toBe('unsupported-source-model');
    expect(
      rejection(
        withCleanXmp(
          `${validChannels}<hdrgm:OffsetSDR><rdf:Seq><rdf:li>0</rdf:li><rdf:li>0</rdf:li></rdf:Seq></hdrgm:OffsetSDR>`
        )
      )
    ).toBe('unsupported-source-model');
  });
});
