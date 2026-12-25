import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useState, useSyncExternalStore } from 'react';
import { type ErasureReading, isReceiptToken, laterOutcome } from '../index';
import { readErasureReceipt } from './http';
import { erasureOf, startErasure, subscribeToErasures, unresolvedErasureOwner } from './requests';

const POLL_MS = 5_000;
const RETRY_MS = 15_000;

/** The subject of a Clerk session token, or null when it can't be read. */
function subjectOf(credential: string): string | null {
  try {
    const payload = credential.split('.')[1].replaceAll('-', '+').replaceAll('_', '/');
    const claims: unknown = JSON.parse(atob(payload));
    return typeof claims === 'object' && claims !== null && 'sub' in claims
      ? String(claims.sub)
      : null;
  } catch {
    return null;
  }
}

/** Opens the receipt even when the page is gone by then, because only that response has the link. */
export function useErasureRequest(
  ownerId: string,
  signedIn: boolean,
  getToken: () => Promise<string | null>
) {
  const client = useQueryClient();
  const subscribe = useCallback(
    (listener: () => void) => subscribeToErasures(client, listener),
    [client]
  );
  const erasure = useSyncExternalStore(subscribe, () => erasureOf(client, ownerId));
  const outcome = erasure?.outcome ?? null;
  const [earlier] = useState(outcome);
  // Another User can sign in after the confirmation, and an erasure can't be undone.
  async function currentCredential() {
    const credential = await getToken();
    return credential && subjectOf(credential) === ownerId ? credential : null;
  }
  return {
    pending: erasure?.pending ?? false,
    outcome: outcome === earlier ? laterOutcome(outcome, signedIn) : outcome,
    submit: () => startErasure(client, ownerId, currentCredential),
  };
}

/** Where a signed-out visitor continues, as the erasure can end the session before its answer. */
export function useUnresolvedErasureOwner(): string | null {
  const client = useQueryClient();
  const [ownerId] = useState(() => unresolvedErasureOwner(client));
  return ownerId;
}

const isFinal = (reading: ErasureReading | undefined) =>
  reading?.kind === 'unavailable' || (reading?.kind === 'receipt' && reading.receipt.completed);

export function useErasureReceipt(receiptToken: string) {
  const readable = isReceiptToken(receiptToken);
  const query = useQuery({
    queryKey: ['erasure-receipt', receiptToken],
    queryFn: ({ signal }) => readErasureReceipt(receiptToken, signal),
    enabled: readable,
    networkMode: 'always',
    retry: false,
    refetchOnWindowFocus: ({ state }) => !isFinal(state.data),
    refetchInterval: ({ state: { data, status } }) => {
      if (isFinal(data)) return false;
      return status === 'error' ? RETRY_MS : POLL_MS;
    },
  });
  const reading: ErasureReading | null = readable ? (query.data ?? null) : { kind: 'unavailable' };
  return {
    reading,
    failed: query.isError,
    checking: query.isFetching,
    retry: () => void query.refetch(),
  };
}
