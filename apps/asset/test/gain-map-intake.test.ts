import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  S3TesterBuilder,
} from '@wallpaperdb/test-utils';
import { ManagedRuntime } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  initialSourcePolicies,
  MandatoryInspection,
  SourceBytes,
  type SourcePolicy,
} from '../src/capabilities/sources/index.js';
import { limitedSourceStorage } from './fixtures/native.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const Tester = createDefaultTesterBuilder().with(DockerTesterBuilder).with(S3TesterBuilder).build();
const tester = new Tester().withS3().withS3Bucket('source-private');
beforeAll(() => tester.setup(), 60000);
afterAll(() => tester.destroy());

const fixture = (name: string) => readFileSync(`./test/fixtures/gain-map/gainmap-${name}.jpg`);
const digestOf = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function inspect(bytes: Buffer, policy: SourcePolicy = initialSourcePolicies.wallpaper) {
  const s3 = tester.getS3();
  const runtime = ManagedRuntime.make(
    limitedSourceStorage({
      endpoint: s3.endpoints.fromHost,
      region: 'us-east-1',
      accessKeyId: s3.options.accessKey,
      secretAccessKey: s3.options.secretKey,
      bucket: 'source-private',
    })
  );
  const id = `candidate_gain_map_${digestOf(bytes)}`;
  try {
    await runtime.runPromise(SourceBytes.use((storage) => storage.put(id, bytes, digestOf(bytes))));
    return await runtime.runPromise(
      MandatoryInspection.use((inspector) => inspector.inspect(id, policy))
    );
  } finally {
    await runtime.dispose();
  }
}

describe('gain-map JPEG mandatory inspection', drivenAdapterIntegrationTests, () => {
  it.each([
    ['android-iso', 'gain-map-iso-jpeg', 384, 512],
    ['android-xmp', 'gain-map-ultra-hdr-jpeg', 403, 302],
    ['apple-new', 'gain-map-apple-jpeg', 384, 512],
    ['apple-old', 'gain-map-apple-maker-note-jpeg', 384, 512],
  ] as const)(
    'verifies the %s file as %s with its base geometry',
    async (name, model, width, height) => {
      const bytes = fixture(name);

      expect(await inspect(bytes)).toEqual({
        kind: 'verified',
        facts: {
          model,
          mimeType: 'image/jpeg',
          width,
          height,
          hasAlpha: false,
          orientation: 1,
          digest: digestOf(bytes),
          byteLength: bytes.length,
        },
      });
    }
  );

  it('rejects a gain-map JPEG whose gain map does not decode', async () => {
    const bytes = Buffer.from(fixture('android-iso'));
    // Cut the gain map's coded data short, keeping its end marker and its declared size.
    bytes.fill(0, bytes.length - 4000, bytes.length - 2);

    expect(await inspect(bytes)).toEqual({ kind: 'rejected', reason: 'invalid-image' });
  });

  it('holds the gain map to the policy geometry as well as the base', async () => {
    const wallpaper = initialSourcePolicies.wallpaper;
    // This file's base is 403x302 and its gain map 512x384.
    const policy = { ...wallpaper, admission: { ...wallpaper.admission, maxAxis: 450 } };

    expect(await inspect(fixture('android-xmp'), policy)).toEqual({
      kind: 'rejected',
      reason: 'geometry-limit',
    });
  });

  it('takes a motion photo only where a crop follows', async () => {
    const bytes = Buffer.concat([fixture('android-xmp'), Buffer.from('ftypisom')]);
    const wallpaper = initialSourcePolicies.wallpaper;
    const cropped = {
      ...wallpaper,
      admission: { ...wallpaper.admission, ignoreAppendedData: true },
    } as const;

    expect(await inspect(bytes)).toEqual({ kind: 'rejected', reason: 'invalid-image' });
    expect(await inspect(bytes, cropped)).toMatchObject({
      kind: 'verified',
      facts: { model: 'gain-map-ultra-hdr-jpeg', byteLength: bytes.length },
    });
  });

  it('does not take a gain-map JPEG as a canonical picture', async () => {
    expect(await inspect(fixture('android-iso'), initialSourcePolicies.picture)).toEqual({
      kind: 'rejected',
      reason: 'noncanonical-picture',
    });
  });
});
