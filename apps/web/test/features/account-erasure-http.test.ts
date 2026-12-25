import { afterEach, describe, expect, it, vi } from 'vitest';
import { readErasureReceipt, sendErasureRequest } from '@/features/account-erasure/adapters/http';
import { drivenAdapterUnitTests } from '../helpers/tags';

const token = 'a'.repeat(43);
const body = {
  status: 'in-progress',
  stages: {
    profile: { state: 'deleted' },
    wallpapers: { state: 'deleted', deletedCount: 3 },
    assets: { state: 'withdrawn' },
    searchIndex: { state: 'requested' },
    clerk: { state: 'in-progress' },
  },
  copiesExpireAt: null,
};
const problem = (name: string, status: number) =>
  Response.json(
    { type: `https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/${name}.md`, status },
    { status }
  );
function answer(response: Response | Error) {
  const fetcher = vi.fn<typeof fetch>(async () => {
    if (response instanceof Error) throw response;
    return response;
  });
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('reading an erasure receipt', drivenAdapterUnitTests, () => {
  it('reads it without a session, a cache or a referrer', async () => {
    const fetcher = answer(Response.json(body));
    await expect(readErasureReceipt(token)).resolves.toEqual({
      kind: 'receipt',
      receipt: {
        completed: false,
        wallpapers: 'deleted',
        deletedWallpapers: 3,
        assets: 'withdrawn',
        identity: 'in-progress',
        copiesExpireAt: null,
      },
    });
    expect(fetcher).toHaveBeenCalledWith(
      `/user/erasure-status/${token}`,
      expect.objectContaining({
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      })
    );
  });

  it('reads the completion and the expiry of remaining copies', async () => {
    answer(
      Response.json({ ...body, status: 'completed', copiesExpireAt: '2027-01-05T10:00:00.000Z' })
    );
    await expect(readErasureReceipt(token)).resolves.toMatchObject({
      receipt: { completed: true, copiesExpireAt: '2027-01-05T10:00:00.000Z' },
    });
  });

  it('recognizes the answer for a receipt that is unavailable', async () => {
    answer(problem('erasure-receipt-unavailable', 404));
    await expect(readErasureReceipt(token)).resolves.toEqual({ kind: 'unavailable' });
  });

  it.each([
    ['a 503', () => problem('erasure-unavailable', 503)],
    ['a 404 of another origin', () => problem('not-found', 404)],
    ['a 404 without a problem', () => new Response('', { status: 404 })],
    ['a 404 with another JSON value', () => Response.json(null, { status: 404 })],
    ['a lost connection', () => new TypeError('Failed to fetch')],
  ])('rejects %s as a temporary failure', async (_name, response) => {
    answer(response());
    await expect(readErasureReceipt(token)).rejects.toThrow();
  });

  it.each([
    { ...body, status: 'done' },
    { ...body, stages: { ...body.stages, assets: { state: 'purged' } } },
    { ...body, stages: { ...body.stages, searchIndex: { state: 'deleted' } } },
    { ...body, stages: { ...body.stages, wallpapers: { state: 'deleted', deletedCount: -1 } } },
    { ...body, stages: { ...body.stages, wallpapers: { state: 'deleted' } } },
    { ...body, copiesExpireAt: 'soon' },
    { ...body, copiesExpireAt: undefined },
    [],
  ])('rejects a receipt that it cannot describe truthfully (%#)', async (malformed) => {
    answer(Response.json(malformed));
    await expect(readErasureReceipt(token)).rejects.toThrow('Invalid erasure response');
  });
});

describe('sending an erasure request', drivenAdapterUnitTests, () => {
  it('returns the receipt token of an accepted request', async () => {
    const fetcher = answer(
      Response.json({ status: 'erasing', receiptToken: token }, { status: 202 })
    );
    await expect(sendErasureRequest('credential')).resolves.toEqual({
      kind: 'accepted',
      receiptToken: token,
    });
    expect(fetcher).toHaveBeenCalledWith(
      '/user/profile/me/erasure',
      expect.objectContaining({
        method: 'POST',
        headers: { Accept: 'application/json', Authorization: 'Bearer credential' },
      })
    );
  });

  it.each([
    ['unauthorized', 'a refused session', () => problem('unauthorized', 401)],
    ['unconfirmed', 'a 503', () => problem('erasure-unavailable', 503)],
    ['unconfirmed', 'an unreadable answer', () => new Response('<html>', { status: 202 })],
    ['unconfirmed', 'a lost connection', () => new TypeError('Failed to fetch')],
  ])('reports %s for %s', async (kind, _name, response) => {
    answer(response());
    await expect(sendErasureRequest('credential')).resolves.toEqual({ kind });
  });
});
