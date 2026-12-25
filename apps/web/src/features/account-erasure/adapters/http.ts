import type { ErasureReading, ErasureReceipt, ErasureRequestResult } from '../index';

const userUrl = (import.meta.env.VITE_USER_URL || '/user').replace(/\/+$/, '');
const TIMEOUT_MS = 20_000;

const invalid = () => new Error('Invalid erasure response');

function record(input: unknown): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw invalid();
  return Object.fromEntries(Object.entries(input));
}

function stateOf<State extends string>(input: unknown, states: readonly State[]): State {
  const value = record(input).state;
  const state = states.find((candidate) => candidate === value);
  if (state === undefined) throw invalid();
  return state;
}

function count(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw invalid();
  return value;
}

function moment(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) throw invalid();
  return value;
}

/** Throws on anything the page could not describe truthfully. */
function receipt(input: unknown): ErasureReceipt {
  const { status, stages, copiesExpireAt } = record(input);
  if (status !== 'in-progress' && status !== 'completed') throw invalid();
  const { profile, wallpapers, assets, searchIndex, clerk } = record(stages);
  stateOf(profile, ['deleted']);
  stateOf(searchIndex, ['requested']);
  return {
    completed: status === 'completed',
    wallpapers: stateOf(wallpapers, ['in-progress', 'deleted']),
    deletedWallpapers: count(record(wallpapers).deletedCount),
    assets: stateOf(assets, ['in-progress', 'withdrawn']),
    identity: stateOf(clerk, ['in-progress', 'deleted']),
    copiesExpireAt: moment(copiesExpireAt),
  };
}

async function isUnavailable(response: Response): Promise<boolean> {
  if (response.status !== 404) return false;
  const { type } = record(await response.json());
  return typeof type === 'string' && type.endsWith('/erasure-receipt-unavailable.md');
}

/** Rejects on a temporary failure. Another 404, for example from the ingress, is one too. */
export async function readErasureReceipt(
  receiptToken: string,
  signal?: AbortSignal
): Promise<ErasureReading> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const response = await fetch(`${userUrl}/erasure-status/${receiptToken}`, {
    headers: { Accept: 'application/json' },
    cache: 'no-store',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (response.ok) return { kind: 'receipt', receipt: receipt(await response.json()) };
  if (await isUnavailable(response)) return { kind: 'unavailable' };
  throw invalid();
}

export async function sendErasureRequest(credential: string): Promise<ErasureRequestResult> {
  try {
    const response = await fetch(`${userUrl}/profile/me/erasure`, {
      method: 'POST',
      headers: { Accept: 'application/json', Authorization: `Bearer ${credential}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status === 401) return { kind: 'unauthorized' };
    if (response.status !== 202) return { kind: 'unconfirmed' };
    return { kind: 'accepted', receiptToken: record(await response.json()).receiptToken };
  } catch {
    return { kind: 'unconfirmed' };
  }
}
