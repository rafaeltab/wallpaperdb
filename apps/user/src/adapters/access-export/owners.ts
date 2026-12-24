import { Data, Effect, Layer } from 'effect';
import { z } from 'zod';
import {
  AccessExportUnavailable,
  type ContributedWallpaper,
  type OwnedAsset,
  OwnedRecords,
} from '../../capabilities/access-export/index.js';
import { monitorDependency } from '../observations/index.js';

interface OwnerServices {
  readonly token?: string;
  readonly wallpaperUrl?: string;
  readonly assetUrl?: string;
  /** Bounds one owner's complete read, across all of its pages. */
  readonly timeoutMs?: number;
}
class OwnerReadError extends Data.TaggedError('OwnerReadError')<{
  readonly category: 'response' | 'continuation';
  readonly status?: number;
}> {}

const wallpaperPage = z.object({
  wallpapers: z.array(
    z.object({
      wallpaperId: z.string(),
      state: z.string(),
      assetId: z.string().nullable(),
      sourceId: z.string().nullable(),
      createdAt: z.string(),
    })
  ),
  nextCursor: z.string().optional(),
});
const assetPage = z.object({
  assets: z.array(
    z.object({
      assetId: z.string(),
      applicationId: z.string(),
      assetType: z.string(),
      createdAt: z.string(),
    })
  ),
  nextCursor: z.string().optional(),
});

/** Response bodies and transport errors can hold personal data, so only a category is kept. */
function diagnostic(cause: unknown) {
  if (cause instanceof OwnerReadError)
    return { category: cause.category, ...(cause.status ? { status: cause.status } : {}) };
  if (cause instanceof z.ZodError) return { category: 'invalid-response' };
  if (cause instanceof DOMException && cause.name === 'TimeoutError')
    return { category: 'timeout' };
  return { category: 'transport' };
}

export const ownedRecordsLayer = (services: OwnerServices) => {
  const readAll = <Page extends { readonly nextCursor?: string }, Item>(input: {
    readonly owner: 'wallpaper' | 'asset';
    readonly origin: string | undefined;
    readonly path: string;
    readonly subject: Readonly<Record<string, string>>;
    readonly schema: z.ZodType<Page>;
    readonly items: (page: Page) => readonly Item[];
  }): Effect.Effect<readonly Item[], AccessExportUnavailable> =>
    Effect.gen(function* () {
      const { origin } = input;
      const { token } = services;
      if (!origin || !token)
        return yield* new AccessExportUnavailable({
          owner: input.owner,
          cause: { category: 'configuration' },
        });
      const span = yield* Effect.currentSpan.pipe(Effect.orDie);
      const traceparent = `00-${span.traceId}-${span.spanId}-${span.sampled ? '01' : '00'}`;
      return yield* Effect.tryPromise({
        try: async (interrupted) => {
          const signal = AbortSignal.any([
            interrupted,
            AbortSignal.timeout(services.timeoutMs ?? 10_000),
          ]);
          const url = `${origin.replace(/\/+$/, '')}${input.path}`;
          const items: Item[] = [];
          const seen = new Set<string>();
          let cursor: string | undefined;
          do {
            const response = await fetch(url, {
              method: 'POST',
              headers: {
                authorization: `Bearer ${token}`,
                'content-type': 'application/json',
                traceparent,
              },
              body: JSON.stringify({ ...input.subject, ...(cursor ? { cursor } : {}) }),
              redirect: 'error',
              signal,
            });
            if (!response.ok) {
              await response.body?.cancel();
              throw new OwnerReadError({ category: 'response', status: response.status });
            }
            const page = input.schema.parse(await response.json());
            items.push(...input.items(page));
            cursor = page.nextCursor;
            if (cursor !== undefined && seen.has(cursor))
              throw new OwnerReadError({ category: 'continuation' });
            if (cursor !== undefined) seen.add(cursor);
          } while (cursor !== undefined);
          return items;
        },
        catch: (cause) =>
          new AccessExportUnavailable({ owner: input.owner, cause: diagnostic(cause) }),
      }).pipe(monitorDependency(input.owner));
    }).pipe(
      Effect.tapError((error) =>
        Effect.logError('Access export owner could not be read', {
          owner: error.owner,
          cause: error.cause,
        })
      ),
      Effect.withSpan(`access-export.owners.${input.owner}`)
    );
  return Layer.succeed(
    OwnedRecords,
    OwnedRecords.of({
      wallpapers: (profileId) =>
        readAll<z.infer<typeof wallpaperPage>, ContributedWallpaper>({
          owner: 'wallpaper',
          origin: services.wallpaperUrl,
          path: '/internal/contributor-wallpapers',
          subject: { contributorId: profileId },
          schema: wallpaperPage,
          items: (page) => page.wallpapers,
        }),
      assets: (profileId) =>
        readAll<z.infer<typeof assetPage>, OwnedAsset>({
          owner: 'asset',
          origin: services.assetUrl,
          path: '/internal/owned-assets',
          subject: { ownerSubject: profileId },
          schema: assetPage,
          items: (page) => page.assets,
        }),
    })
  );
};
