import { ManagedRuntime } from 'effect';
import sharp from 'sharp';
import { describe, expect, it, onTestFinished } from 'vitest';
import { orientationFixture } from '@wallpaperdb/test-utils/fixtures';
import {
  type AssetBody,
  ImageTransformer,
  type ImageGeometry,
} from '../src/capabilities/delivery/index.js';
import { limitedTransformer } from './fixtures/native.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const rotated = { width: 80, height: 120, requiresOrientation: true };
const source = (chunk: () => Promise<Uint8Array>, close = () => {}): AssetBody => ({
  close,
  async *[Symbol.asyncIterator]() {
    yield await chunk();
  },
});
async function resize(body: AssetBody, expected: ImageGeometry, timeoutMs = 30000) {
  const runtime = ManagedRuntime.make(limitedTransformer({ maxInputPixels: 1_000_000, timeoutMs }));
  onTestFinished(() => runtime.dispose());
  const output = await runtime.runPromise(
    ImageTransformer.use((t) =>
      t.resize(body, { width: 40, fit: 'contain', mimeType: 'image/png', expected })
    )
  );
  const chunks = [];
  for await (const chunk of output) chunks.push(chunk);
  return Buffer.concat(chunks);
}

describe('transform with expected geometry', drivenAdapterIntegrationTests, () => {
  it('transforms a source that has the expected geometry', async () => {
    const output = await resize(
      source(() => orientationFixture('jpeg', 6)),
      rotated
    );
    expect(await sharp(output).metadata()).toMatchObject({ width: 40, height: 60 });
  });
  it.each([{ width: 81 }, { height: 119 }, { requiresOrientation: false }])(
    'fails without output when the source differs from %j',
    async (difference) => {
      await expect(
        resize(
          source(() => orientationFixture('jpeg', 6)),
          { ...rotated, ...difference }
        )
      ).rejects.toMatchObject({ _tag: 'DeliveryUnavailable', operation: 'geometry_mismatch' });
    }
  );
  it('does not blame the geometry when a transform runs out of time', async () => {
    let release = () => {};
    const stalled = new Promise<Uint8Array>((resolve) => {
      release = () => resolve(new Uint8Array());
    });
    await expect(
      resize(
        source(() => stalled, release),
        rotated,
        1000
      )
    ).rejects.toThrow('Image encoding deadline exceeded');
  });
  it('does not blame the geometry when reading the source fails', async () => {
    const failure = resize(
      source(async () => {
        throw new Error('storage read interrupted');
      }),
      rotated
    );
    await expect(failure).rejects.toThrow();
    await expect(failure).rejects.not.toMatchObject({ operation: 'geometry_mismatch' });
  });
});
