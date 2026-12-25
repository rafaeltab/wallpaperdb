import {
  type QueryClient,
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {
  createErasureRequest,
  type ErasureOutcome,
  type ErasureReading,
  isReceiptToken,
} from '../index';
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

type ErasureRequest = ReturnType<typeof createErasureRequest>;
const requests = new WeakMap<QueryClient, Map<string, ErasureRequest>>();

/** Shared by every page visit, so that leaving the page neither allows a second request nor
 * forgets that one may have started. */
function requestOf(client: QueryClient, ownerId: string): ErasureRequest {
  const owners = requests.get(client) ?? new Map<string, ErasureRequest>();
  requests.set(client, owners);
  const request =
    owners.get(ownerId) ?? createErasureRequest({ send: sendErasureRequest, open: openReceipt });
  owners.set(ownerId, request);
  return request;
}

/** Opens the receipt even when the page is gone by then, because only that response has the link. */
export function useErasureRequest(ownerId: string, getToken: () => Promise<string | null>) {
  const client = useQueryClient();
  const mutationKey = ['account-erasure', ownerId];
  const pending = useIsMutating({ mutationKey }) > 0;
  const mutation = useMutation({
    mutationKey,
    mutationFn: (running: Promise<ErasureOutcome>) => running,
    networkMode: 'always',
    retry: false,
    gcTime: 0,
  });
  // Another User can sign in after the confirmation, and an erasure can't be undone.
  async function currentCredential() {
    const credential = await getToken();
    return credential && subjectOf(credential) === ownerId ? credential : null;
  }
  return {
    pending,
    outcome: mutation.data ?? null,
    submit: () => {
      const running = requestOf(client, ownerId)(currentCredential);
      if (running) mutation.mutate(running);
    },
  };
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
