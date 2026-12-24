import { Data, Effect, Layer } from 'effect';
import { ErasureFailure, IdentityDeletion } from '../../capabilities/erasure/index.js';
import { monitorDependency } from '../observations/index.js';

class IdentityDeletionRejected extends Data.TaggedError('IdentityDeletionRejected')<{
  readonly category: 'configuration' | 'response';
  readonly status?: number;
}> {}

export const clerkIdentityDeletionLayer = (config: { readonly clerkSecretKey?: string }) =>
  Layer.succeed(IdentityDeletion, {
    delete: (profileId) =>
      Effect.tryPromise({
        try: async (signal) => {
          if (!config.clerkSecretKey)
            throw new IdentityDeletionRejected({ category: 'configuration' });
          const response = await fetch(
            `https://api.clerk.com/v1/users/${encodeURIComponent(profileId)}`,
            {
              method: 'DELETE',
              headers: { authorization: `Bearer ${config.clerkSecretKey}` },
              signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
            }
          );
          await response.body?.cancel();
          if (!response.ok && response.status !== 404)
            throw new IdentityDeletionRejected({ category: 'response', status: response.status });
        },
        // Transport errors can contain the request URL, which names the User.
        catch: (cause) =>
          new ErasureFailure({
            operation: 'delete-identity',
            cause:
              cause instanceof IdentityDeletionRejected
                ? { category: cause.category, ...(cause.status ? { status: cause.status } : {}) }
                : { category: 'transport' },
          }),
      }).pipe(
        monitorDependency('identity-deletion'),
        Effect.tapError((failure) =>
          Effect.logError('Identity deletion failed; will retry', { cause: failure.cause })
        ),
        Effect.withSpan('erasure.identities.delete')
      ),
  });
