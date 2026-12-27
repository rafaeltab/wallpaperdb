import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { httpBackfillSource } from '../src/adapters/backfill-sources/index.js';
import { buildVersionedProfile as profile } from './dsl/domain/catalogue.js';
import { buildProfilePublished as published } from './dsl/domain/events.js';
import { gatewayDsl } from './dsl/index.js';
import { drivenAdapterUnitTests } from './tags.js';

describe('Owning service as a backfill source', drivenAdapterUnitTests, () => {
  const owner = gatewayDsl.backfills.ownerServer();
  afterEach(() => owner.closeAll());

  it('reads the pages of an owner that follows the contract', async () => {
    const ids = Array.from({ length: 101 }, (_, index) => `user-${String(index).padStart(3, '0')}`);
    const origin = await owner.serveProfiles(async ({ after, limit }) => {
      const rest = ids.filter((id) => after === undefined || id > after);
      const read = rest.slice(0, limit);
      return {
        entities: read.map((id) => ({ id, revision: 7, snapshot: {} })),
        ...(rest.length > limit ? { nextCursor: read[limit - 1] } : {}),
      };
    });

    const { name, read } = owner.createProfileSource(`${origin}/`);
    expect(name).toBe('profiles');

    const first = await Effect.runPromise(read(undefined));
    expect(first.changes).toHaveLength(100);
    expect(first.changes[0]).toEqual(published(profile('user-000', 7)));
    expect(first.next).toBeDefined();

    const last = await Effect.runPromise(read(first.next));
    expect(last).toEqual({ changes: [published(profile('user-100', 7))] });
  });

  it('reports a refused credential by status', async () => {
    const origin = await owner.serveProfiles(async () => ({ entities: [] }));

    expect((await owner.readFailure(origin, 'x'.repeat(40))).cause).toEqual({
      category: 'response',
      status: 401,
    });
  });

  it('does not call an owner without a token', async () => {
    const adapter = httpBackfillSource(
      { collection: 'profiles', origin: 'http://owner.invalid', toChange: () => undefined },
      undefined
    );

    const error = await Effect.runPromise(adapter.read(undefined).pipe(Effect.flip));
    expect(error.cause).toEqual({ category: 'configuration' });
  });

  it('refuses a snapshot it cannot translate without repeating it', async () => {
    const origin = await owner.serveProfiles(async () => ({
      entities: [{ id: 'private-id', revision: 1, snapshot: 'broken' }],
    }));

    const error = await owner.readFailure(origin);
    expect(error.cause).toEqual({ category: 'invalid-snapshot' });
    expect(JSON.stringify(error)).not.toContain('private-id');
  });

  it('refuses a response that breaks the contract', async () => {
    const origin = await owner.serve((server) => {
      server.post('/internal/backfill/profiles', async () => ({
        entities: [{ id: 'private-id' }],
      }));
    });

    expect((await owner.readFailure(origin)).cause).toEqual({ category: 'invalid-page' });
  });

  it('refuses a response that is not JSON', async () => {
    const origin = await owner.serve((server) => {
      server.post('/internal/backfill/profiles', async () => 'private text');
    });

    expect((await owner.readFailure(origin)).cause).toEqual({ category: 'invalid-page' });
  });

  it('reports why an owner cannot be reached', async () => {
    const origin = await owner.serveProfiles(async () => ({ entities: [] }));
    await owner.closeAll();

    expect((await owner.readFailure(origin)).cause).toEqual({
      category: 'transport',
      code: 'ECONNREFUSED',
    });
  });

  it('does not hide a defect in the translation', async () => {
    const origin = await owner.serveProfiles(async () => ({
      entities: [{ id: 'user', revision: 1, snapshot: {} }],
    }));
    const defect = new Error('broken translation');
    const { read } = httpBackfillSource(
      {
        collection: 'profiles',
        origin,
        toChange: () => {
          throw defect;
        },
      },
      gatewayDsl.backfills.defaultSourceToken
    );

    // `Effect.result` captures declared failures, so only a defect rejects.
    await expect(Effect.runPromise(Effect.result(read(undefined)))).rejects.toThrow(defect);
  });

  it('does not follow redirects with its credential', async () => {
    let followed = false;
    const target = await owner.serve((server) => {
      server.all('/*', async () => {
        followed = true;
        return { entities: [] };
      });
    });
    const origin = await owner.serve((server) => {
      server.post('/internal/backfill/profiles', (_request, reply) =>
        reply.redirect(`${target}/elsewhere`, 307)
      );
    });

    expect((await owner.readFailure(origin)).cause).toEqual({ category: 'transport' });
    expect(followed).toBe(false);
  });
});
