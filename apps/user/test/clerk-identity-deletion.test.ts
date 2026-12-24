import { inspect } from 'node:util';
import { Effect, Layer, Metric } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clerkIdentityDeletionLayer } from '../src/adapters/erasure/index.js';
import { IdentityDeletion } from '../src/capabilities/erasure/index.js';
import { drivenAdapterUnitTests } from './helpers/tags.js';

const remove = (clerkSecretKey: string | undefined = 'test-secret') =>
  IdentityDeletion.use((identities) => identities.delete('user/a')).pipe(
    Effect.provide(clerkIdentityDeletionLayer({ clerkSecretKey }))
  );
const respond = (response: () => Promise<Response>) => {
  const fetch = vi.fn(response);
  vi.stubGlobal('fetch', fetch);
  return fetch;
};
afterEach(() => vi.unstubAllGlobals());

describe('Clerk identity deletion adapter', drivenAdapterUnitTests, () => {
  it('deletes the encoded user with an authenticated, abortable request', async () => {
    const fetch = respond(async () => Response.json({ deleted: true }));
    await Effect.runPromise(remove());
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      'https://api.clerk.com/v1/users/user%2Fa',
      expect.objectContaining({
        method: 'DELETE',
        headers: { authorization: 'Bearer test-secret' },
        signal: expect.any(AbortSignal),
      })
    );
  });

  it('accepts a user that is already gone', async () => {
    respond(async () => new Response(null, { status: 404 }));
    await expect(Effect.runPromise(remove())).resolves.toBeUndefined();
  });

  it.each([401, 429, 500])('reports response status %i as a failure to retry', async (status) => {
    respond(async () => new Response('private upstream diagnostic', { status }));
    const failure = await Effect.runPromise(Effect.flip(remove()));
    expect(failure).toMatchObject({
      _tag: 'ErasureFailure',
      operation: 'delete-identity',
      cause: { category: 'response', status },
    });
    expect(inspect(failure, { depth: null })).not.toContain('private');
  });

  it('keeps the user out of transport diagnostics', async () => {
    respond(() => Promise.reject(new Error('GET /users/private-user-marker failed')));
    const failure = await Effect.runPromise(Effect.flip(remove()));
    expect(failure).toMatchObject({ cause: { category: 'transport' } });
    expect(inspect(failure, { depth: null })).not.toContain('private-user-marker');
  });

  it('contacts nobody without a configured key', async () => {
    const fetch = respond(async () => Response.json({}));
    const failure = await Effect.runPromise(Effect.flip(remove('')));
    expect(failure).toMatchObject({ cause: { category: 'configuration' } });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('exposes a failing identity deletion to dependency monitoring', async () => {
    respond(async () => new Response(null, { status: 500 }));
    const metrics = await Effect.runPromise(
      Effect.flip(remove()).pipe(
        Effect.andThen(Metric.snapshot),
        Effect.provide(Layer.succeed(Metric.MetricRegistry, new Map()))
      )
    );
    expect(metrics).toContainEqual(
      expect.objectContaining({
        id: 'user.dependency.last_operation_healthy',
        attributes: { dependency: 'identity-deletion' },
        state: { value: 0 },
      })
    );
  });
});
