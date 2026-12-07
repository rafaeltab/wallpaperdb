import { createServer } from 'node:http';
import { once } from 'node:events';
import { Effect, ManagedRuntime } from 'effect';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { expect, it } from 'vitest';
import { CreatorAuthentication } from '../src/capabilities/creation/index.js';
import { creatorAuthenticationLayer } from '../src/adapters/creators/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

it(
  'verifies the configured session profile with real signatures and remote keys before mapping its Owner namespace',
  drivenAdapterIntegrationTests,
  async () => {
    const key = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(key.publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' };
    const server = createServer((_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ keys: [jwk] }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing address');
    const provider = {
      issuer: 'https://selected.clerk.accounts.dev',
      ownerNamespace: 'configured-namespace',
      jwksUrl: `http://127.0.0.1:${address.port}/keys`,
      audience: ['asset-author'],
      authorizedParties: ['https://web.example'],
      requireAuthorizedParty: true,
    };
    const runtime = ManagedRuntime.make(creatorAuthenticationLayer([provider]));
    const token = (claims: Record<string, unknown> = {}) =>
      new SignJWT({ sid: 'sess_selected_profile', azp: 'https://web.example', ...claims })
        .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
        .setIssuer(provider.issuer)
        .setSubject('user_selected_profile')
        .setAudience('asset-author')
        .setIssuedAt()
        .setExpirationTime('2m')
        .sign(key.privateKey);
    try {
      const verify = (token: string) =>
        runtime.runPromise(
          CreatorAuthentication.use((service) => service.verify(`Bearer ${token}`))
        );
      expect(await verify(await token())).toEqual({
        namespace: 'configured-namespace',
        subject: 'user_selected_profile',
      });
      // A template has the same general claims and signing key, but no session binding.
      expect(await verify(await token({ sid: undefined }))).toBeNull();
      expect(await verify(await token({ sid: '' }))).toBeNull();
      expect(await verify(await token({ sid: 42 }))).toBeNull();
      expect(await verify(await token({ azp: 'https://other.example' }))).toBeNull();
      expect(await verify(await token({ azp: undefined }))).toBeNull();
      const expired = await new SignJWT({
        sid: 'sess_selected_profile',
        azp: 'https://web.example',
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
        .setIssuer(provider.issuer)
        .setSubject('user_selected_profile')
        .setAudience('asset-author')
        .setIssuedAt(1)
        .setExpirationTime(2)
        .sign(key.privateKey);
      expect(await verify(expired)).toBeNull();
      const wrongAudience = await new SignJWT({
        sid: 'sess_selected_profile',
        azp: 'https://web.example',
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
        .setIssuer(provider.issuer)
        .setSubject('user_selected_profile')
        .setAudience('other')
        .setIssuedAt()
        .setExpirationTime('2m')
        .sign(key.privateKey);
      expect(await verify(wrongAudience)).toBeNull();
      expect(await verify('malformed-token')).toBeNull();
      const wrongSigner = await generateKeyPair('RS256');
      const forged = await new SignJWT({ sid: 'sess_selected_profile', azp: 'https://web.example' })
        .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
        .setIssuer(provider.issuer)
        .setSubject('other-creator')
        .setAudience('asset-author')
        .setIssuedAt()
        .setExpirationTime('2m')
        .sign(wrongSigner.privateKey);
      expect(await verify(forged)).toBeNull();
      expect(
        await runtime.runPromise(CreatorAuthentication.use((service) => service.verify(undefined)))
      ).toBeNull();
    } finally {
      await runtime.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
);

it(
  'returns a typed retryable failure when configured keys cannot be retrieved',
  drivenAdapterIntegrationTests,
  async () => {
    const runtime = ManagedRuntime.make(
      creatorAuthenticationLayer([
        {
          issuer: 'https://selected.clerk.accounts.dev',
          ownerNamespace: 'authors',
          jwksUrl: 'http://127.0.0.1:1/keys',
          audience: [],
          authorizedParties: [],
          requireAuthorizedParty: false,
        },
      ])
    );
    const key = await generateKeyPair('RS256');
    const token = await new SignJWT({ sid: 'sess_dependency_health' })
      .setProtectedHeader({ alg: 'RS256', kid: 'unknown-key' })
      .setIssuer('https://selected.clerk.accounts.dev')
      .setSubject('creator')
      .setIssuedAt()
      .setExpirationTime('2m')
      .sign(key.privateKey);
    try {
      const result = await runtime.runPromise(
        CreatorAuthentication.use((auth) => auth.verify(`Bearer ${token}`)).pipe(Effect.result)
      );
      expect(result._tag).toBe('Failure');
      if (result._tag === 'Failure')
        expect(result.failure).toMatchObject({
          _tag: 'WorkflowFailure',
          operation: 'verify-creator',
        });
    } finally {
      await runtime.dispose();
    }
  }
);
