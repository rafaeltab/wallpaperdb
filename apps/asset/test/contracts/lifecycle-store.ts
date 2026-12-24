import { Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it, type TestOptions } from 'vitest';
import type {
  Acceptance,
  LifecycleStorePort,
  Owner,
} from '../../src/capabilities/lifecycle/index.js';
const contractAcceptance: Acceptance = {
  context: { occurrence: { source: 'https://test/contracts', id: 'create' } },
  revision: 'revision-1',
  applicationId: 'user',
  canonical: 'create-contract',
  ownerSubject: 'owner',
  correlation: { commandId: 'contract-create', applicationReference: 'profile' },
  decision: {
    kind: 'create',
    assetType: 'picture',
    owner: { namespace: 'clerk', subject: 'owner' },
  },
};
export function lifecycleStoreContract(
  classification: TestOptions,
  open: () => Promise<{
    port: LifecycleStorePort;
    activate: (revision: string) => Promise<unknown>;
    close: () => Promise<unknown>;
  }>
) {
  it(
    'keys lookup, preserves command replay/conflict, never reuses terminal identity and fences stale writes',
    classification,
    async () => {
      const f = await open();
      const accept = (input: Acceptance) => Effect.runPromise(f.port.accept(input));
      try {
        const created = await accept(contractAcceptance);
        if (created.outcome !== 'created') throw new Error('Expected creation');
        expect(await Effect.runPromise(f.port.find('asset_unknown'))).toBeNull();
        expect(await Effect.runPromise(f.port.find(created.assetId))).toEqual({
          id: created.assetId,
          applicationId: 'user',
          assetType: 'picture',
          owner: { namespace: 'clerk', subject: 'owner' },
        });
        expect(await accept(contractAcceptance)).toEqual(created);
        expect(await accept({ ...contractAcceptance, canonical: 'different' })).toMatchObject({
          outcome: 'rejected',
          reason: 'idempotency-conflict',
        });
        expect(await accept({ ...contractAcceptance, ownerSubject: 'other' })).toMatchObject({
          outcome: 'rejected',
          reason: 'idempotency-conflict',
        });
        const otherApplication = await accept({
          ...contractAcceptance,
          applicationId: 'wallpaper',
        });
        expect(otherApplication.outcome).toBe('created');
        expect(otherApplication.assetId).not.toBe(created.assetId);
        const deletion: Acceptance = {
          ...contractAcceptance,
          canonical: 'delete-contract',
          ownerSubject: undefined,
          correlation: { commandId: 'contract-delete', applicationReference: 'profile' },
          decision: {
            kind: 'delete',
            assetId: created.assetId,
            evidenceRetentionMsByType: { picture: 1000 },
          },
        };
        expect(await accept(deletion)).toMatchObject({
          outcome: 'deleted',
          assetId: created.assetId,
        });
        expect(await Effect.runPromise(f.port.find(created.assetId))).toBeNull();
        expect(await accept(contractAcceptance)).toEqual(created);
        const fresh = await accept({
          ...contractAcceptance,
          canonical: 'fresh',
          correlation: { ...contractAcceptance.correlation, commandId: 'fresh' },
        });
        expect(fresh.outcome).toBe('created');
        expect(fresh.assetId).not.toBe(created.assetId);
        await f.activate('revision-2');
        await expect(accept(contractAcceptance)).rejects.toThrow();
        expect(await accept({ ...contractAcceptance, revision: 'revision-2' })).toEqual(created);
        expect(await Effect.runPromise(f.port.find(created.assetId))).toBeNull();
      } finally {
        await f.close();
      }
    }
  );
  it(
    'returns the original creation for a replay after deletion without still knowing its owner',
    classification,
    async () => {
      const f = await open();
      const accept = (input: Acceptance) => Effect.runPromise(f.port.accept(input));
      const creation: Acceptance = {
        ...contractAcceptance,
        canonical: 'create-forgotten',
        correlation: { commandId: 'create-forgotten', applicationReference: 'profile' },
      };
      try {
        const created = await accept(creation);
        if (created.outcome !== 'created') throw new Error('Expected creation');
        await accept({
          ...creation,
          canonical: 'delete-forgotten',
          ownerSubject: undefined,
          correlation: { commandId: 'delete-forgotten', applicationReference: 'profile' },
          decision: {
            kind: 'delete',
            assetId: created.assetId,
            evidenceRetentionMsByType: { picture: 1000 },
          },
        });
        expect(await accept(creation)).toEqual(created);
        expect(await accept({ ...creation, ownerSubject: 'other' })).toEqual(created);
        expect(await accept({ ...creation, canonical: 'different' })).toMatchObject({
          outcome: 'rejected',
          reason: 'idempotency-conflict',
        });
      } finally {
        await f.close();
      }
    }
  );
  it(
    'lists exactly the live Assets of one Owner, across applications, in resumable creation order',
    classification,
    async () => {
      const f = await open();
      const create = async (commandId: string, applicationId: string, owner: Owner) => {
        const result = await Effect.runPromise(
          f.port.accept({
            ...contractAcceptance,
            applicationId,
            canonical: commandId,
            ownerSubject: owner.subject,
            correlation: { commandId, applicationReference: 'listing' },
            decision: { kind: 'create', assetType: 'picture', owner },
          })
        );
        if (result.outcome !== 'created') throw new Error('Expected creation');
        return result.assetId;
      };
      const lister = { namespace: 'clerk', subject: 'listing-owner' };
      try {
        const first = await create('list-1', 'user', lister);
        await create('list-other-subject', 'user', { ...lister, subject: 'someone-else' });
        const second = await create('list-2', 'wallpaper', lister);
        await create('list-other-namespace', 'user', { ...lister, namespace: 'elsewhere' });
        const removed = await create('list-3', 'user', lister);
        const third = await create('list-4', 'user', lister);
        await Effect.runPromise(
          f.port.accept({
            ...contractAcceptance,
            canonical: 'list-delete',
            ownerSubject: undefined,
            correlation: { commandId: 'list-delete', applicationReference: 'listing' },
            decision: {
              kind: 'delete',
              assetId: removed,
              evidenceRetentionMsByType: { picture: 1000 },
            },
          })
        );
        const list = (after: number, limit: number) =>
          Effect.runPromise(f.port.owned(lister, after, limit));
        const page = await list(0, 2);
        expect(page).toEqual([
          {
            id: first,
            applicationId: 'user',
            assetType: 'picture',
            createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/),
            position: expect.any(Number),
          },
          expect.objectContaining({ id: second, applicationId: 'wallpaper' }),
        ]);
        const rest = await list(page.at(-1)?.position ?? 0, 2);
        expect(rest.map((asset) => asset.id)).toEqual([third]);
        expect(await list(rest.at(-1)?.position ?? 0, 2)).toEqual([]);
      } finally {
        await f.close();
      }
    }
  );
}

/** Cases that share one database keep apart through the owner each one names. */
export function ownerErasureContract(
  classification: TestOptions,
  open: () => Promise<{ port: LifecycleStorePort; close: () => Promise<unknown> }>
) {
  const erasedAt = Date.parse('2030-01-01T00:00:00.000Z');
  const fencedUntil = new Date('2030-01-15T00:00:00.000Z');
  const using = (port: LifecycleStorePort, owner: string, namespace = 'clerk') => {
    const issue = (
      commandId: string,
      applicationId: string,
      decision: Acceptance['decision'],
      ownerSubject?: string
    ): Acceptance => ({
      context: { occurrence: { source: 'https://test/contracts', id: commandId } },
      revision: 'revision-1',
      applicationId,
      canonical: JSON.stringify([decision.kind, commandId]),
      ...(ownerSubject ? { ownerSubject } : {}),
      correlation: { commandId, applicationReference: 'reference' },
      decision,
    });
    const acceptAt = (time: number, input: Acceptance) =>
      Effect.runPromise(
        TestClock.setTime(time).pipe(
          Effect.andThen(port.accept(input)),
          Effect.provide(TestClock.layer())
        )
      );
    return {
      find: (assetId: string | null) => Effect.runPromise(port.find(assetId ?? '')),
      owned: async () =>
        (await Effect.runPromise(port.owned({ namespace, subject: owner }, 0, 10))).map(
          ({ id }) => id
        ),
      create: (commandId: string, applicationId = 'wallpaper', time = erasedAt) =>
        acceptAt(
          time,
          issue(
            commandId,
            applicationId,
            { kind: 'create', assetType: applicationId, owner: { namespace, subject: owner } },
            owner
          )
        ),
      erase: (commandId: string, time = erasedAt) =>
        acceptAt(
          time,
          issue(
            commandId,
            'user',
            { kind: 'erase-owner', owner: { namespace, subject: owner }, fencedUntil },
            owner
          )
        ),
    };
  };

  it(
    'erases an Owner’s Assets from every application, and repeats the first count',
    classification,
    async () => {
      const f = await open();
      const owner = using(f.port, 'erased');
      const others = [using(f.port, 'bystander'), using(f.port, 'erased', 'other-namespace')];
      try {
        const owned = [await owner.create('e-1'), await owner.create('e-2', 'user')];
        const kept = [
          await others[0]?.create('e-bystander'),
          await others[1]?.create('e-namespace'),
        ];
        expect(await owner.owned()).toEqual(owned.map(({ assetId }) => assetId));
        const erased = {
          commandId: 'erase-every',
          applicationReference: 'reference',
          outcome: 'owner-erased',
          assetId: null,
          deletedAssets: 2,
        };
        expect(await owner.erase('erase-every')).toEqual(erased);
        for (const { assetId } of owned) expect(await owner.find(assetId)).toBeNull();
        expect(await owner.owned()).toEqual([]);
        for (const [index, other] of others.entries())
          expect(await other.owned()).toEqual([kept[index]?.assetId]);
        for (const asset of kept)
          expect(await owner.find(asset?.assetId ?? null)).toMatchObject({ id: asset?.assetId });
        expect(await owner.erase('erase-every')).toEqual(erased);
        expect(await owner.erase('erase-again')).toMatchObject({ deletedAssets: 0 });
        expect(await owner.erase('erase-every')).toEqual(erased);
        expect(await owner.create('e-1')).toEqual(owned[0]);
      } finally {
        await f.close();
      }
    }
  );

  it(
    'rejects creation for an erased Owner until the fence ends, whichever application asks',
    classification,
    async () => {
      const f = await open();
      const owner = using(f.port, 'fenced');
      try {
        await owner.erase('erase-fenced');
        const rejected = { outcome: 'rejected', assetId: null, reason: 'owner-erased' };
        expect(await owner.create('f-1')).toMatchObject(rejected);
        expect(await owner.create('f-2', 'user', fencedUntil.getTime() - 1)).toMatchObject(
          rejected
        );
        expect(await using(f.port, 'unfenced').create('f-other')).toMatchObject({
          outcome: 'created',
        });
        expect(await owner.create('f-3', 'user', fencedUntil.getTime())).toMatchObject({
          outcome: 'created',
        });
        expect(await owner.create('f-1', 'wallpaper', fencedUntil.getTime())).toMatchObject(
          rejected
        );
      } finally {
        await f.close();
      }
    }
  );

  it(
    'refuses to confirm an erasure when its command is reused for another Owner',
    classification,
    async () => {
      const f = await open();
      const other = using(f.port, 'reused-second');
      try {
        const asset = await other.create('r-1');
        await using(f.port, 'reused-first').erase('erase-reused');
        expect(await other.erase('erase-reused')).toMatchObject({
          outcome: 'rejected',
          reason: 'idempotency-conflict',
        });
        expect(await other.find(asset.assetId)).toMatchObject({ id: asset.assetId });
      } finally {
        await f.close();
      }
    }
  );
}
