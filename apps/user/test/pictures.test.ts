import { Effect, Layer, ManagedRuntime } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { PictureCodec, Pictures, picturesLayer } from '../src/capabilities/pictures/index.js';
import { capabilityTests } from './helpers/tags.js';

const runtimes: Array<{ dispose(): Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
});

function setup(maxOutputBytes = 5242880, normalize: (bytes: Buffer) => Buffer = (bytes) => bytes) {
  const policies: unknown[] = [];
  const runtime = ManagedRuntime.make(
    picturesLayer({ profilePictureMaxBytes: maxOutputBytes }).pipe(
      Layer.provide(
        Layer.succeed(PictureCodec, {
          process: (bytes, policy) => {
            policies.push(policy);
            return Effect.succeed(
              bytes.length === 0
                ? {
                    _tag: 'Rejected',
                    reason: 'invalid-picture',
                    message: 'Picture could not be decoded',
                  }
                : {
                    _tag: 'Processed',
                    picture: {
                      bytes: normalize(bytes),
                      mimeType: 'image/webp',
                      width: 512,
                      height: 512,
                    },
                  }
            );
          },
        })
      )
    )
  );
  runtimes.push(runtime);
  return {
    policies,
    run: <A>(operation: (pictures: Pictures) => Effect.Effect<A, unknown>) =>
      runtime.runPromise(Effect.flatMap(Pictures, operation)),
  };
}

describe('Picture capability', capabilityTests, () => {
  it('supplies effective normalization policy and rejects oversized final output', async () => {
    const test = setup(4, () => Buffer.from('normalized'));
    const outcome = await test.run((pictures) =>
      pictures.canonicalize({ profileId: 'owner' }, Buffer.from('src'))
    );
    expect(outcome).toMatchObject({ _tag: 'Rejected', reason: 'picture-too-large' });
    expect(test.policies).toEqual([
      {
        output: { width: 512, height: 512, mimeType: 'image/webp', colorSpace: 'srgb' },
        maxOutputBytes: 4,
        acceptedSourceFormats: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
        animation: { available: true },
        encoding: { staticQuality: 85, animationQuality: 85 },
      },
    ]);
  });

  it('returns canonical codec output without changing its bytes', async () => {
    const output = Buffer.from('canonical');
    const test = setup(100, () => output);
    const result = await test.run((pictures) =>
      pictures.canonicalize({ profileId: 'owner' }, Buffer.from('source'))
    );
    expect(result).toEqual({
      _tag: 'Processed',
      picture: { bytes: output, mimeType: 'image/webp', width: 512, height: 512 },
    });
  });

  it('rejects invalid bytes and absent principals without calling the codec', async () => {
    const test = setup();
    expect(
      await test.run((pictures) => pictures.canonicalize({ profileId: '' }, Buffer.from('image')))
    ).toMatchObject({ _tag: 'Rejected', reason: 'unauthorized' });
    expect(test.policies).toEqual([]);
    expect(
      await test.run((pictures) => pictures.canonicalize({ profileId: 'owner' }, Buffer.alloc(0)))
    ).toMatchObject({ _tag: 'Rejected', reason: 'invalid-picture' });
  });
});
