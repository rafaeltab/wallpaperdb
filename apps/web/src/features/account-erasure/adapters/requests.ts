import type { QueryClient } from '@tanstack/react-query';
import { createErasureRequest, type ErasureOutcome, laterOutcome } from '../index';
import { sendErasureRequest } from './http';
import { openReceipt } from './location';

interface Erasure {
  readonly request: ReturnType<typeof createErasureRequest>;
  readonly pending: boolean;
  readonly outcome: ErasureOutcome | null;
}

interface Erasures {
  readonly byOwner: Map<string, Erasure>;
  readonly listeners: Set<() => void>;
  /** The User whose erasure a signed-out visitor may continue. */
  lastOwner: string | null;
}

/** Shared by every page visit, so that leaving the page neither allows a second request nor
 * forgets that one may have started. */
const erasures = new WeakMap<QueryClient, Erasures>();

function erasuresOf(client: QueryClient): Erasures {
  const known = erasures.get(client) ?? {
    byOwner: new Map(),
    listeners: new Set(),
    lastOwner: null,
  };
  erasures.set(client, known);
  return known;
}

function update(all: Erasures, ownerId: string, erasure: Erasure | null) {
  if (erasure) all.byOwner.set(ownerId, erasure);
  else all.byOwner.delete(ownerId);
  for (const listener of all.listeners) listener();
}

export function subscribeToErasures(client: QueryClient, listener: () => void) {
  const { listeners } = erasuresOf(client);
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export const erasureOf = (client: QueryClient, ownerId: string): Erasure | null =>
  erasuresOf(client).byOwner.get(ownerId) ?? null;

export function startErasure(
  client: QueryClient,
  ownerId: string,
  currentCredential: () => Promise<string | null>
) {
  const all = erasuresOf(client);
  const request =
    all.byOwner.get(ownerId)?.request ??
    createErasureRequest({
      send: sendErasureRequest,
      open: (token) => {
        if (all.lastOwner === ownerId) openReceipt(token);
      },
    });
  const running = request(currentCredential);
  if (!running) return;
  all.lastOwner = ownerId;
  update(all, ownerId, { request, pending: true, outcome: null });
  const settle = (outcome: ErasureOutcome) =>
    update(all, ownerId, all.lastOwner === ownerId ? { request, pending: false, outcome } : null);
  running.then(settle, () => settle({ kind: 'failed', mayHaveStarted: true }));
}

/** The User whose erasure is unresolved although nobody is signed in any more. */
export function unresolvedErasureOwner(client: QueryClient): string | null {
  const { lastOwner } = erasuresOf(client);
  const erasure = lastOwner === null ? null : erasureOf(client, lastOwner);
  return erasure && (erasure.pending || laterOutcome(erasure.outcome, false)) ? lastOwner : null;
}

/** Someone else at this browser must not see or continue a previous User's erasure. */
export function forgetErasuresOfOthers(client: QueryClient, userId: string) {
  const all = erasuresOf(client);
  if (all.lastOwner !== userId) all.lastOwner = null;
  for (const [ownerId, { pending }] of all.byOwner)
    if (ownerId !== userId && !pending) update(all, ownerId, null);
}
