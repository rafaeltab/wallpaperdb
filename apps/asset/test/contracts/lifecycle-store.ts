import { Effect } from 'effect';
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
