import { useMutation, useQuery } from '@tanstack/react-query';
import { useRef } from 'react';
import { createErasureRequest, type ErasureReading, isReceiptToken } from '../index';
import { readErasureReceipt, sendErasureRequest } from './http';
import { openReceipt } from './location';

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

/**
 * The request for one User, who must stay the same for this component's lifetime. It opens the
 * receipt even when the component is gone by then, because only this response has the link.
 */
export function useErasureRequest(ownerId: string, getToken: () => Promise<string | null>) {
  const latestToken = useRef(getToken);
  latestToken.current = getToken;
  const request = useRef<ReturnType<typeof createErasureRequest>>(null);
  request.current ??= createErasureRequest({
    // Another User can sign in after the confirmation, and an erasure can't be undone.
    async credential() {
      const credential = await latestToken.current();
      return credential && subjectOf(credential) === ownerId ? credential : null;
    },
    send: sendErasureRequest,
    open: openReceipt,
  });
  const send = request.current;
  const mutation = useMutation({
    mutationFn: (running: ReturnType<typeof send> & object) => running,
    networkMode: 'always',
    retry: false,
    gcTime: 0,
  });
  return {
    pending: mutation.isPending,
    outcome: mutation.data ?? null,
    submit: () => {
      const running = send();
      if (running) mutation.mutate(running);
    },
  };
}

export function useErasureReceipt(receiptToken: string) {
  const readable = isReceiptToken(receiptToken);
  const query = useQuery({
    queryKey: ['erasure-receipt', receiptToken],
    queryFn: ({ signal }) => readErasureReceipt(receiptToken, signal),
    enabled: readable,
    networkMode: 'always',
    retry: false,
    refetchOnWindowFocus: true,
    refetchInterval: ({ state: { data, status } }) => {
      if (data?.kind === 'unavailable' || (data?.kind === 'receipt' && data.receipt.completed))
        return false;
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
