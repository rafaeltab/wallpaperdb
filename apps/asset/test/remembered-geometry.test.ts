import { Deferred, Effect, Fiber, Layer, ManagedRuntime } from 'effect';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  AssetDelivery,
  AssetReader,
  Catalog,
  DeliveryUnavailable,
  ImageTransformer,
  PictureAuthority,
  deliveryLayer,
  type ImageGeometry,
  type ResizeOptions,
  type Wallpaper,
} from '../src/capabilities/delivery/index.js';
import { controlledDeliveryCatalog } from './fixtures/controlled-delivery-catalog.js';
import { capabilityTests } from './helpers/tags.js';

const wallpaper: Wallpaper = {
  id: 'wall',
  storageBucket: 'assets',
  storageKey: 'original',
  mimeType: 'image/jpeg',
  fileSizeBytes: 8,
  width: 3840,
  height: 2160,
};
const small = { width: 640, height: 360, fit: 'contain' } as const;
const offline = (operation: string) =>
  new DeliveryUnavailable({ operation, cause: new Error('offline') });

/** One wallpaper with one variant, 640x360 unless `variantSize` catalogs another size. `inspectWith` replaces the inspection of its bytes. */
function fixture({
  original = { width: 3840, height: 2160, requiresOrientation: false },
  variant = { width: 640, height: 360, requiresOrientation: false },
  variantSize = { width: 640, height: 360 },
  remembered,
  geometryWritesFail = false,
}: {
  original?: ImageGeometry;
  variant?: ImageGeometry;
  variantSize?: { width: number; height: number };
  remembered?: { original?: ImageGeometry; variant?: ImageGeometry };
  geometryWritesFail?: boolean;
} = {}) {
  const catalog = controlledDeliveryCatalog(
    [{ ...wallpaper, inspectedGeometry: remembered?.original }],
    [
      {
        id: 'small',
        wallpaperId: 'wall',
        storageBucket: 'assets',
        storageKey: 'variant',
        ...variantSize,
        inspectedGeometry: remembered?.variant,
      },
    ]
  );
  const objects = new Map([
    ['original', original],
    ['variant', variant],
  ]);
  const reads: string[] = [];
  const inspections: string[] = [];
  const resizes: string[] = [];
  let failingResizes = 0;
  let resizeFailure = 'resize';
  const opened = new WeakMap<object, string>();
  let inspectWith: Effect.Effect<void, DeliveryUnavailable> = Effect.void;
  const keyOf = (body: object) => opened.get(body) ?? 'unknown';
  const dependencies = Layer.mergeAll(
    Layer.succeed(Catalog, {
      ...catalog.port,
      ...(geometryWritesFail
        ? { rememberGeometry: () => Effect.fail(offline('remember-geometry')) }
        : {}),
    }),
    Layer.succeed(AssetReader, {
      read: ({ storageKey }) =>
        Effect.sync(() => {
          reads.push(storageKey);
          if (!objects.has(storageKey)) return null;
          const body = {
            close() {},
            async *[Symbol.asyncIterator]() {
              yield Buffer.from(storageKey);
            },
          };
          opened.set(body, storageKey);
          return body;
        }),
    }),
    Layer.succeed(ImageTransformer, {
      inspect: (body) =>
        Effect.gen(function* () {
          const key = keyOf(body);
          inspections.push(key);
          yield* inspectWith;
          const geometry = objects.get(key);
          if (!geometry) throw new Error(`Inspected a missing object: ${key}`);
          return geometry;
        }),
      resize: (body) =>
        Effect.sync(() => {
          resizes.push(keyOf(body));
          const fails = failingResizes > 0;
          if (fails) failingResizes--;
          return {
            close() {},
            async *[Symbol.asyncIterator]() {
              if (fails) throw offline(resizeFailure);
              yield Buffer.from(`resized ${keyOf(body)}`);
            },
          };
        }),
    }),
    Layer.succeed(PictureAuthority, { isAvailable: () => Effect.succeed(false) })
  );
  /** A service process: it shares the catalog and storage with others, but no memory. */
  const start = () => {
    const runtime = ManagedRuntime.make(
      deliveryLayer({
        maxResizeWidth: 7680,
        maxResizeHeight: 4320,
        maxOutputPixels: 33177600,
      }).pipe(Layer.provide(dependencies))
    );
    onTestFinished(() => runtime.dispose());
    const request = (options: ResizeOptions = small) =>
      AssetDelivery.use((delivery) => delivery.wallpaper('wall', options)).pipe(
        Effect.flatMap((outcome) =>
          outcome._tag === 'Found'
            ? Effect.promise(async () => {
                const chunks = [];
                for await (const chunk of outcome.body) chunks.push(chunk);
                return Buffer.concat(chunks).toString();
              })
            : Effect.succeed(outcome._tag)
        )
      );
    return {
      request,
      get: (options?: ResizeOptions) => runtime.runPromise(request(options)),
      run: runtime.runPromise,
    };
  };
  return {
    start,
    reads,
    inspections,
    resizes,
    failResizes: (count: number, operation = 'resize') => {
      failingResizes = count;
      resizeFailure = operation;
    },
    lose: (key: 'original' | 'variant') => objects.delete(key),
    removeWallpaper: () => catalog.removeWallpaper('wall'),
    inspectWith: (effect: typeof inspectWith) => {
      inspectWith = effect;
    },
  };
}

describe('delivery from remembered geometry', capabilityTests, () => {
  it('reads only the delivered object once its geometry is known, also after a restart', async () => {
    const f = fixture();
    expect(await f.start().get()).toBe('variant');
    expect(f.inspections).toEqual(['original', 'variant']);
    f.reads.length = 0;

    const restarted = f.start();
    expect(await restarted.get()).toBe('variant');
    expect(await restarted.get({ width: 3840, height: 2160, fit: 'contain' })).toBe('original');
    expect(await restarted.get({ width: 1920, height: 1080, fit: 'contain' })).toBe(
      'resized original'
    );
    expect(f.reads).toEqual(['variant', 'original', 'original']);
    expect(f.inspections).toEqual(['original', 'variant']);
  });
  it('shares one inspection between concurrent first requests', async () => {
    const f = fixture();
    const app = f.start();
    const delivered = await app.run(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        f.inspectWith(
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(finish)))
        );
        const requests = yield* Effect.forEach(Array.from({ length: 20 }), () =>
          Effect.forkChild(app.request())
        );
        yield* Deferred.await(started);
        for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow;
        yield* Deferred.succeed(finish, undefined);
        return yield* Effect.forEach(requests, (request) => Fiber.join(request));
      })
    );
    expect(delivered).toEqual(Array.from({ length: 20 }, () => 'variant'));
    expect(f.inspections).toEqual(['original', 'variant']);
  });
  it('finishes a shared inspection for the remaining request when another aborts, and stops it with the last', async () => {
    const f = fixture();
    const app = f.start();
    await app.run(
      Effect.gen(function* () {
        let interrupted = 0;
        const begin = Effect.fnUntraced(function* () {
          const started = yield* Deferred.make<void>();
          const finish = yield* Deferred.make<void>();
          f.inspectWith(
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(finish)),
              Effect.onInterrupt(() => Effect.sync(() => interrupted++))
            )
          );
          const first = yield* Effect.forkChild(app.request());
          yield* Deferred.await(started);
          const second = yield* Effect.forkChild(app.request());
          for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow;
          return { first, second, finish };
        });

        const abandoned = yield* begin();
        yield* Fiber.interrupt(abandoned.first);
        expect(interrupted).toBe(0);
        yield* Fiber.interrupt(abandoned.second);
        expect(interrupted).toBe(1);

        const kept = yield* begin();
        yield* Fiber.interrupt(kept.first);
        yield* Deferred.succeed(kept.finish, undefined);
        expect(yield* Fiber.join(kept.second)).toBe('variant');
        expect(interrupted).toBe(1);
      })
    );
    expect(f.inspections).toEqual(['original', 'original', 'variant']);
  });
  it('inspects again after a failed inspection', async () => {
    const f = fixture();
    const app = f.start();
    f.inspectWith(Effect.fail(offline('inspect_image')));
    await expect(app.get()).rejects.toMatchObject({ operation: 'inspect_image' });
    f.inspectWith(Effect.void);
    expect(await app.get()).toBe('variant');
    expect(f.inspections).toEqual(['original', 'original', 'variant']);
  });
  it('still delivers when geometry cannot be stored', async () => {
    const f = fixture({ geometryWritesFail: true });
    const app = f.start();
    expect(await app.get()).toBe('variant');
    expect(await app.get()).toBe('variant');
  });
  it.each([
    {
      name: 'an original that requires orientation',
      geometry: { original: { width: 3840, height: 2160, requiresOrientation: true } },
    },
    {
      name: 'a variant that requires orientation',
      geometry: { variant: { width: 640, height: 360, requiresOrientation: true } },
    },
    {
      name: 'a variant smaller than its nominal size',
      geometry: { variant: { width: 600, height: 338, requiresOrientation: false } },
    },
  ])('keeps transforming the original for $name', async ({ geometry }) => {
    const f = fixture(geometry);
    const app = f.start();
    expect(await app.get()).toBe('resized original');
    f.inspections.length = 0;
    expect(await app.get()).toBe('resized original');
    expect(f.inspections).toEqual([]);
  });
  it('stops delivering a wallpaper removed from the catalog', async () => {
    const f = fixture();
    const app = f.start();
    expect(await app.get()).toBe('variant');
    f.removeWallpaper();
    expect(await app.get()).toBe('NotFound');
  });
  it('stops delivering when the stored objects are gone', async () => {
    const f = fixture();
    const app = f.start();
    expect(await app.get()).toBe('variant');
    f.lose('variant');
    expect(await app.get()).toBe('resized original');
    f.lose('original');
    expect(await app.get()).toBe('NotFound');
  });
  it('keeps delivering a retained variant after its inspected original is gone', async () => {
    const f = fixture({ variant: { width: 600, height: 338, requiresOrientation: false } });
    const app = f.start();
    expect(await app.get()).toBe('resized original');
    f.lose('original');
    expect(await app.get()).toBe('resized variant');
  });
  it('stops judging a request by the geometry of an original that is gone', async () => {
    const f = fixture({
      original: { width: 4000, height: 6000, requiresOrientation: true },
      variant: { width: 3840, height: 2560, requiresOrientation: false },
      variantSize: { width: 3840, height: 2560 },
    });
    const app = f.start();
    const tooTallForTheOriginal = { width: 3000, fit: 'contain' } as const;
    expect(await app.get(tooTallForTheOriginal)).toBe('Rejected');
    expect(await app.get(tooTallForTheOriginal)).toBe('Rejected');
    f.lose('original');
    expect(await app.get(tooTallForTheOriginal)).toBe('resized variant');
    f.lose('variant');
    expect(await app.get(tooTallForTheOriginal)).toBe('NotFound');
  });
  it('corrects remembered geometry that would refuse a valid request', async () => {
    const f = fixture({
      remembered: { original: { width: 3840, height: 9000, requiresOrientation: false } },
    });
    const app = f.start();
    const options = { width: 1920, fit: 'contain' } as const;
    expect(await app.get(options)).toBe('resized original');
    f.inspections.length = 0;
    expect(await app.get(options)).toBe('resized original');
    expect(f.inspections).toEqual([]);
  });
  it('inspects the bytes again and retries once when a transform fails on remembered geometry', async () => {
    const f = fixture({
      remembered: { original: { width: 3000, height: 2000, requiresOrientation: false } },
    });
    const app = f.start();
    const options = { width: 1000, height: 500, fit: 'contain' } as const;
    f.failResizes(1);
    expect(await app.get(options)).toBe('resized original');
    expect(f.inspections).toEqual(['original']);
    expect(await app.get({ width: 3840, height: 2160, fit: 'contain' })).toBe('original');
    f.resizes.length = 0;
    f.failResizes(Number.POSITIVE_INFINITY);
    await expect(app.get(options)).rejects.toThrow();
    expect(f.resizes).toEqual(['original', 'original']);
  });
  it('does not repeat a transform that ran out of time', async () => {
    const f = fixture({
      remembered: { original: { width: 3000, height: 2000, requiresOrientation: false } },
    });
    f.failResizes(1, 'resize_deadline');
    await expect(f.start().get({ width: 1000, height: 500, fit: 'contain' })).rejects.toMatchObject(
      { operation: 'resize_deadline' }
    );
    expect(f.resizes).toEqual(['original']);
    expect(f.inspections).toEqual([]);
  });
  it('delivers from two replicas that inspect the same object at the same time', async () => {
    const f = fixture();
    const replicas = [f.start(), f.start()];
    const delivered = await Promise.all(replicas.map((replica) => replica.get()));
    expect(delivered).toEqual(['variant', 'variant']);
    f.inspections.length = 0;
    expect(await Promise.all(replicas.map((replica) => replica.get()))).toEqual(delivered);
    expect(f.inspections).toEqual([]);
  });
});
