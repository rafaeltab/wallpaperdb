import { Effect, Layer, ManagedRuntime } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  type AssetBody,
  AssetDelivery,
  AssetReader,
  Catalog,
  DeliveryUnavailable,
  PictureAuthority,
  deliveryLayer,
} from '../src/capabilities/delivery/index.js';
import { capabilityTests } from './helpers/tags.js';

function stream(bytes: Uint8Array): AssetBody {
  return {
    close() {},
    async *[Symbol.asyncIterator]() {
      yield bytes;
    },
  };
}

function fixture(overrides: { authorityFailure?: boolean; maxPictureBytes?: number } = {}) {
  let available = true;
  let objectPresent = true;
  const reads: string[] = [];
  const runtime = ManagedRuntime.make(
    deliveryLayer({ maxPictureBytes: overrides.maxPictureBytes }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(Catalog, {
            findCurrentPicture: (id) =>
              Effect.succeed(
                id === 'pic_1' ? { storageBucket: 'pictures', storageKey: 'pic_1.webp' } : null
              ),
          }),
          Layer.succeed(AssetReader, {
            read: (asset) => {
              reads.push(asset.storageKey);
              return Effect.succeed(objectPresent ? stream(new Uint8Array([1, 2, 3])) : null);
            },
          }),
          Layer.succeed(PictureAuthority, {
            isAvailable: () =>
              overrides.authorityFailure
                ? Effect.fail(new DeliveryUnavailable({ operation: 'authority', cause: 'down' }))
                : Effect.succeed(available),
          })
        )
      )
    )
  );
  return {
    reads,
    deny() {
      available = false;
    },
    loseObject() {
      objectPresent = false;
    },
    run: <A, E>(effect: Effect.Effect<A, E, AssetDelivery>) => runtime.runPromise(effect),
  };
}

describe('asset delivery', capabilityTests, () => {
  it('fails closed when authority is unavailable without reading storage', async () => {
    const f = fixture({ authorityFailure: true });
    await expect(
      f.run(Effect.flatMap(AssetDelivery, (d) => d.picture('pic_1')))
    ).rejects.toMatchObject({ operation: 'authority' });
    expect(f.reads).toEqual([]);
  });

  it('rejects oversized full picture reads before making them cacheable', async () => {
    const f = fixture({ maxPictureBytes: 2 });
    await expect(
      f.run(Effect.flatMap(AssetDelivery, (d) => d.picture('pic_1')))
    ).rejects.toMatchObject({ operation: 'read_picture' });
  });

  it('treats an authorized picture with a missing object as unavailable', async () => {
    const f = fixture();
    f.loseObject();
    await expect(
      f.run(Effect.flatMap(AssetDelivery, (d) => d.picture('pic_1')))
    ).rejects.toMatchObject({ _tag: 'DeliveryUnavailable', operation: 'read_picture' });
  });

  it('verifies picture availability and returns fully read bytes', async () => {
    const f = fixture();
    const result = await f.run(Effect.flatMap(AssetDelivery, (d) => d.picture('pic_1')));
    expect(result._tag).toBe('Found');
    if (result._tag !== 'Found') throw new Error('expected picture');
    expect(result.fileSizeBytes).toBe(3);
    expect(result.mimeType).toBe('image/webp');
    f.deny();
    f.reads.length = 0;
    expect(await f.run(Effect.flatMap(AssetDelivery, (d) => d.picture('pic_1')))).toEqual({
      _tag: 'NotFound',
    });
    expect(f.reads).toEqual([]);
  });
});
