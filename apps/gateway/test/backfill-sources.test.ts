import { type BackfillRead, registerBackfillRoute } from '@wallpaperdb/backfill';
import { Effect } from 'effect';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { httpBackfillSource } from '../src/adapters/backfill-sources/index.js';
import { profile, published } from './helpers/profile-tombstone-contract.js';
import { drivenAdapterUnitTests } from './helpers/tags.js';

const token = 'gateway-backfill-token-of-more-than-32-characters';

describe('Owning service as a backfill source', drivenAdapterUnitTests, () => {
  const owners: FastifyInstance[] = [];
  afterEach(async () => {
    await Promise.all(owners.splice(0).map((owner) => owner.close()));
  });

  async function serve(configure: (owner: FastifyInstance) => void) {
    const owner = Fastify();
    owners.push(owner);
    configure(owner);
    return owner.listen({ port: 0, host: '127.0.0.1' });
  }
  const profilesOwner = (read: BackfillRead) =>
    serve((owner) => registerBackfillRoute(owner, { collection: 'profiles', token, read }));
  const source = (origin: string, presented: string | undefined = token) =>
    httpBackfillSource(
      {
        collection: 'profiles',
        origin,
        toChange: ({ id, revision, snapshot }) =>
          snapshot === 'broken' ? undefined : published(profile(id, Number(revision))),
      },
      presented
    );
  const failure = (origin: string, presented?: string) =>
    Effect.runPromise(source(origin, presented).read(undefined).pipe(Effect.flip));

  it('reads the pages of an owner that follows the contract', async () => {
    const ids = Array.from({ length: 101 }, (_, index) => `user-${String(index).padStart(3, '0')}`);
    const origin = await profilesOwner(async ({ after, limit }) => {
      const rest = ids.filter((id) => after === undefined || id > after);
      const read = rest.slice(0, limit);
      return {
        entities: read.map((id) => ({ id, revision: 7, snapshot: {} })),
        ...(rest.length > limit ? { nextCursor: read[limit - 1] } : {}),
      };
    });
    const { name, read } = source(`${origin}/`);
    expect(name).toBe('profiles');
    const first = await Effect.runPromise(read(undefined));
    expect(first.changes).toHaveLength(100);
    expect(first.changes[0]).toEqual(published(profile('user-000', 7)));
    expect(first.next).toBeDefined();
    const last = await Effect.runPromise(read(first.next));
    expect(last).toEqual({ changes: [published(profile('user-100', 7))] });
  });

  it('reports a refused credential by status', async () => {
    const origin = await profilesOwner(async () => ({ entities: [] }));
    expect((await failure(origin, 'x'.repeat(40))).cause).toEqual({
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
    const origin = await profilesOwner(async () => ({
      entities: [{ id: 'private-id', revision: 1, snapshot: 'broken' }],
    }));
    const error = await failure(origin);
    expect(error.cause).toEqual({ category: 'invalid-snapshot' });
    expect(JSON.stringify(error)).not.toContain('private-id');
  });

  it('refuses a response that breaks the contract', async () => {
    const origin = await serve((owner) => {
      owner.post('/internal/backfill/profiles', async () => ({ entities: [{ id: 'private-id' }] }));
    });
    expect((await failure(origin)).cause).toEqual({ category: 'invalid-page' });
  });

  it('refuses a response that is not JSON', async () => {
    const origin = await serve((owner) => {
      owner.post('/internal/backfill/profiles', async () => 'private text');
    });
    expect((await failure(origin)).cause).toEqual({ category: 'invalid-page' });
  });

  it('reports why an owner cannot be reached', async () => {
    const origin = await profilesOwner(async () => ({ entities: [] }));
    await Promise.all(owners.splice(0).map((owner) => owner.close()));
    expect((await failure(origin)).cause).toEqual({ category: 'transport', code: 'ECONNREFUSED' });
  });

  it('does not hide a defect in the translation', async () => {
    const origin = await profilesOwner(async () => ({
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
      token
    );
    // `Effect.result` captures declared failures, so only a defect rejects.
    await expect(Effect.runPromise(Effect.result(read(undefined)))).rejects.toThrow(defect);
  });

  it('does not follow redirects with its credential', async () => {
    let followed = false;
    const target = await serve((owner) => {
      owner.all('/*', async () => {
        followed = true;
        return { entities: [] };
      });
    });
    const origin = await serve((owner) => {
      owner.post('/internal/backfill/profiles', (_request, reply) =>
        reply.redirect(`${target}/elsewhere`, 307)
      );
    });
    expect((await failure(origin)).cause).toEqual({ category: 'transport' });
    expect(followed).toBe(false);
  });
});
