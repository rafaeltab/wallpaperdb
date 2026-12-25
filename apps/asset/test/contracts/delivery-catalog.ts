import { Effect } from 'effect';
import { expect, it, type TestOptions } from 'vitest';
import type { Catalog, Variant, Wallpaper } from '../../src/capabilities/delivery/index.js';

export const contractWallpaper: Wallpaper = {
  id: 'wlpr_contract',
  storageBucket: 'wallpapers',
  storageKey: 'contract/original',
  mimeType: 'image/jpeg',
  fileSizeBytes: 500,
  width: 1200,
  height: 800,
};
export const contractVariant: Variant & { readonly wallpaperId: string } = {
  id: 'var_contract',
  wallpaperId: contractWallpaper.id,
  storageBucket: 'wallpapers',
  storageKey: 'contract/600',
  width: 600,
  height: 400,
};

/** Every opened catalog holds the contract wallpaper and variant, neither inspected yet. */
export function rememberedGeometryContract(
  classification: TestOptions,
  open: () => Promise<{ port: Catalog; close: () => Promise<unknown> }>
) {
  const original = { width: 800, height: 1200, requiresOrientation: true };
  const variant = { width: 599, height: 401, requiresOrientation: false };
  const stored = (port: Catalog) =>
    Effect.runPromise(
      Effect.all({
        wallpaper: port.findWallpaper(contractWallpaper.id),
        variant: port.findSmallestVariant(contractWallpaper.id, 1, 1),
      })
    );

  it(
    'remembers each entry separately without changing its catalog facts',
    classification,
    async () => {
      const { port, close } = await open();
      try {
        const before = await stored(port);
        expect(before.wallpaper?.inspectedGeometry ?? null).toBeNull();
        expect(before.variant?.inspectedGeometry ?? null).toBeNull();
        await Effect.runPromise(
          port.rememberGeometry({ ...contractWallpaper, source: 'original' }, original)
        );
        expect((await stored(port)).variant?.inspectedGeometry ?? null).toBeNull();
        await Effect.runPromise(
          port.rememberGeometry({ ...contractVariant, source: 'variant' }, variant)
        );
        const { wallpaperId: _parent, ...variantFacts } = contractVariant;
        expect(await stored(port)).toMatchObject({
          wallpaper: { ...contractWallpaper, inspectedGeometry: original },
          variant: { ...variantFacts, inspectedGeometry: variant },
        });
      } finally {
        await close();
      }
    }
  );
  it.each([{ storageKey: 'other-object' }, { storageBucket: 'other-bucket' }, { id: 'gone' }])(
    'ignores geometry of an entry that is gone or names another object: %j',
    classification,
    async (change) => {
      const { port, close } = await open();
      try {
        await Effect.runPromise(
          Effect.all([
            port.rememberGeometry(
              { ...contractWallpaper, source: 'original', ...change },
              original
            ),
            port.rememberGeometry({ ...contractVariant, source: 'variant', ...change }, variant),
          ])
        );
        const after = await stored(port);
        expect(after.wallpaper?.inspectedGeometry ?? null).toBeNull();
        expect(after.variant?.inspectedGeometry ?? null).toBeNull();
      } finally {
        await close();
      }
    }
  );
  it('replaces remembered geometry and settles concurrent writers', classification, async () => {
    const { port, close } = await open();
    try {
      const target = { ...contractWallpaper, source: 'original' } as const;
      await Effect.runPromise(port.rememberGeometry(target, variant));
      await Effect.runPromise(
        Effect.all(
          Array.from({ length: 20 }, () => port.rememberGeometry(target, original)),
          { concurrency: 'unbounded' }
        )
      );
      expect((await stored(port)).wallpaper?.inspectedGeometry).toEqual(original);
    } finally {
      await close();
    }
  });
}
