import { type BackfillRequest, backfillPageSchema, backfillPath } from '@wallpaperdb/backfill';
import { Data, Effect } from 'effect';
import { z } from 'zod';
import {
  type BackfillPage,
  type BackfillSource,
  BackfillSourceUnavailable,
} from '../../capabilities/backfill/index.js';
import type { ProjectionChange } from '../../capabilities/projection/index.js';
import type { OwnerCollection } from './owner-collection.js';

export { assetColorsCollection } from './asset-colors.js';
export type { OwnerCollection } from './owner-collection.js';
export { profileCollection } from './profiles.js';
export { assetCapabilitiesCollection } from './asset-capabilities.js';
export { wallpaperCollection } from './wallpapers.js';

/** How `fetch` reports a system error such as ECONNREFUSED. */
const transportCause = z.object({ cause: z.object({ code: z.string().regex(/^[A-Z0-9_]+$/) }) });

const pageSize = 100;
const timeoutMs = 30_000;

class OwnerReadError extends Data.TaggedError('OwnerReadError')<{
  readonly category: 'configuration' | 'response' | 'invalid-page';
  readonly status?: number;
}> {}

/** Response bodies and transport errors can hold personal data, so only a category is kept. */
function diagnostic(cause: unknown) {
  if (cause instanceof OwnerReadError)
    return {
      category: cause.category,
      ...(cause.status === undefined ? {} : { status: cause.status }),
    };
  if (cause instanceof DOMException && cause.name === 'TimeoutError')
    return { category: 'timeout' };
  const parsed = transportCause.safeParse(cause);
  return { category: 'transport', ...(parsed.success ? { code: parsed.data.cause.code } : {}) };
}

export function httpBackfillSource(
  { collection, origin, toChange }: OwnerCollection,
  token: string | undefined
): BackfillSource {
  const url = `${origin.replace(/\/+$/, '')}${backfillPath(collection)}`;
  const request = async (
    cursor: string | undefined,
    traceparent: string,
    interrupted: AbortSignal
  ) => {
    if (token === undefined) throw new OwnerReadError({ category: 'configuration' });
    const body: BackfillRequest = {
      limit: pageSize,
      ...(cursor === undefined ? {} : { cursor }),
    };
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        traceparent,
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.any([interrupted, AbortSignal.timeout(timeoutMs)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new OwnerReadError({ category: 'response', status: response.status });
    }
    const page = backfillPageSchema.safeParse(
      await response.json().catch((cause: unknown) => {
        if (cause instanceof SyntaxError) return undefined;
        throw cause;
      })
    );
    if (!page.success) throw new OwnerReadError({ category: 'invalid-page' });
    return page.data;
  };
  return {
    name: collection,
    read: Effect.fn('catalogue.backfill.read-owner')(function* (cursor) {
      const span = yield* Effect.currentSpan.pipe(Effect.orDie);
      yield* Effect.annotateCurrentSpan('backfill.source', collection);
      const traceparent = `00-${span.traceId}-${span.spanId}-${span.sampled ? '01' : '00'}`;
      const { entities, nextCursor } = yield* Effect.tryPromise({
        try: (signal) => request(cursor, traceparent, signal),
        catch: (cause) => new BackfillSourceUnavailable({ cause: diagnostic(cause) }),
      }).pipe(
        Effect.tapError((error) =>
          Effect.logError('Backfill source read failed', {
            collection,
            cause: error.cause,
          })
        )
      );
      const changes: ProjectionChange[] = [];
      for (const { id, revision, snapshot } of entities) {
        const change = toChange({ id, revision, snapshot });
        if (change === undefined) {
          const failure = new BackfillSourceUnavailable({
            cause: { category: 'invalid-snapshot' },
          });
          yield* Effect.logError('Backfill source returned invalid snapshot', {
            collection,
            cause: failure.cause,
          });
          return yield* failure;
        }
        changes.push(change);
      }
      const page: BackfillPage = {
        changes,
        ...(nextCursor === undefined ? {} : { next: nextCursor }),
      };
      return page;
    }),
  };
}
