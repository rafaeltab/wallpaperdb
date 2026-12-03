import { Effect, Layer } from 'effect';
import { createRemoteJWKSet, decodeJwt, errors, jwtVerify, type JWTPayload } from 'jose';
import { CreatorAuthentication, WorkflowFailure } from '../../capabilities/creation/index.js';
import type { WorkflowConfig } from '../../workflow-config.js';

type IdentityProvider = WorkflowConfig['identityProviders'][number];

function readCreatorToken(authorization: string | undefined) {
  if (!authorization || authorization.length > 8192 || !/^Bearer [^\s]+$/i.test(authorization))
    return undefined;
  const token = authorization.slice(7);
  try {
    const issuer = decodeJwt(token).iss;
    return issuer ? { token, issuer } : undefined;
  } catch {
    return undefined;
  }
}

function authorizedPartyMatches(authorizedParty: unknown, provider: IdentityProvider): boolean {
  return authorizedParty === undefined
    ? !provider.requireAuthorizedParty
    : typeof authorizedParty === 'string' && provider.authorizedParties.includes(authorizedParty);
}

function creatorFromClaims(payload: JWTPayload, provider: IdentityProvider) {
  // Clerk JWT templates cannot carry the session-bound sid claim.
  if (typeof payload.sid !== 'string' || !payload.sid.length) return null;
  if (!provider.audience.length && payload.aud !== undefined) return null;
  if (!authorizedPartyMatches(payload.azp, provider)) return null;
  if (
    typeof payload.sub !== 'string' ||
    !payload.sub.length ||
    Buffer.byteLength(payload.sub) > 256
  )
    return null;
  return { namespace: provider.ownerNamespace, subject: payload.sub };
}

function isRejectedCredential(cause: unknown): boolean {
  return (
    cause instanceof errors.JWTExpired ||
    cause instanceof errors.JWTClaimValidationFailed ||
    cause instanceof errors.JWSSignatureVerificationFailed ||
    cause instanceof errors.JWSInvalid ||
    cause instanceof errors.JWTInvalid ||
    cause instanceof errors.JWKSNoMatchingKey ||
    cause instanceof errors.JOSEAlgNotAllowed
  );
}

export function creatorAuthenticationLayer(providers: WorkflowConfig['identityProviders']) {
  return Layer.sync(CreatorAuthentication, () => {
    const configured = new Map(
      providers.map((provider) => [
        provider.issuer,
        {
          provider,
          keys: createRemoteJWKSet(new URL(provider.jwksUrl), { timeoutDuration: 5000 }),
        },
      ])
    );
    return CreatorAuthentication.of({
      verify: (authorization) =>
        Effect.tryPromise({
          try: async () => {
            const credential = readCreatorToken(authorization);
            if (!credential) return null;
            const { token, issuer } = credential;
            const selected = configured.get(issuer);
            if (!selected) return null;
            const { provider, keys } = selected;
            try {
              const { payload } = await jwtVerify(token, keys, {
                issuer: provider.issuer,
                algorithms: ['RS256'],
                requiredClaims: ['sub', 'exp', 'iat'],
                ...(provider.audience.length ? { audience: provider.audience } : {}),
              });
              return creatorFromClaims(payload, provider);
            } catch (cause) {
              if (isRejectedCredential(cause)) return null;
              throw cause;
            }
          },
          catch: (cause) => new WorkflowFailure({ operation: 'verify-creator', cause }),
        }).pipe(
          Effect.tapError((error) =>
            Effect.logError('Creator identity provider unavailable', { cause: error.cause })
          ),
          Effect.withSpan('wallpaper.creator.verify')
        ),
    });
  });
}
