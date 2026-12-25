import {
  type BackfillEntity,
  type BackfillRequest,
  backfillPageSchema,
  backfillPath,
} from '@wallpaperdb/backfill';
import { Data, Effect } from 'effect';
import {
  type BackfillPage,
  type BackfillSource,
  BackfillSourceUnavailable,
} from '../../capabilities/backfill/index.js';
import type { ProjectionChange } from '../../capabilities/projection/index.js';

export interface OwnerCollection {
  readonly collection: string;
  /** The private origin of the service that owns the collection. */
  readonly origin: string;
  /** Returns undefined for a snapshot that breaks the owner's contract. */
  toChange(entity: BackfillEntity): ProjectionChange | undefined;
}

const pageSize = 100;
const timeoutMs = 30_000;

class OwnerReadError extends Data.TaggedError('OwnerReadError')<{
  readonly category: 'configuration' | 'response' | 'invalid-page' | 'invalid-snapshot';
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
  return { category: 'transport' };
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
  ): Promise<BackfillPage> => {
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
    const page = backfillPageSchema.safeParse(await response.json());
    if (!page.success) throw new OwnerReadError({ category: 'invalid-page' });
    const changes = page.data.entities.map(({ id, revision, snapshot }) => {
      const change = toChange({ id, revision, snapshot });
      if (change === undefined) throw new OwnerReadError({ category: 'invalid-snapshot' });
      return change;
    });
    const { nextCursor } = page.data;
    return { changes, ...(nextCursor === undefined ? {} : { next: nextCursor }) };
  };
  return {
    name: collection,
    read: Effect.fn('catalogue.backfill.read-owner')(function* (cursor) {
      const span = yield* Effect.currentSpan.pipe(Effect.orDie);
      yield* Effect.annotateCurrentSpan('backfill.source', collection);
      const traceparent = `00-${span.traceId}-${span.spanId}-${span.sampled ? '01' : '00'}`;
      return yield* Effect.tryPromise({
        try: (signal) => request(cursor, traceparent, signal),
        catch: (cause) => new BackfillSourceUnavailable({ cause: diagnostic(cause) }),
      });
    }),
  };
}
