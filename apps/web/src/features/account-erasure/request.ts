import { isReceiptToken } from './receipt';

export type ErasureRequestResult =
  | { readonly kind: 'accepted'; readonly receiptToken: unknown }
  | { readonly kind: 'unauthorized' }
  /** No usable answer arrived, so the erasure may have started. */
  | { readonly kind: 'unconfirmed' };

export type ErasureOutcome =
  | { readonly kind: 'accepted'; readonly receiptToken: string }
  /** mayHaveStarted: an earlier or this request reached User without a usable answer. */
  | { readonly kind: 'failed'; readonly mayHaveStarted: boolean }
  | { readonly kind: 'signed-out'; readonly mayHaveStarted: boolean };

export interface ErasureRequestPorts {
  /** A credential of the User who confirmed, or null when that User is no longer signed in. */
  credential(): Promise<string | null>;
  send(credential: string): Promise<ErasureRequestResult>;
  open(receiptToken: string): void;
}

export const confirmationPhrase = 'delete my account';
export const isConfirmed = (typed: string) =>
  typed.trim().replace(/\s+/g, ' ').toLowerCase() === confirmationPhrase;

/**
 * One User's request. A repeat gets another token for the same erasure. The call returns null while
 * another one is running and after one was accepted.
 *
 * The erasure ends the session, so a repeat can find no current credential. The last one usually
 * still works for a moment, and it is the only way left to get a receipt.
 */
export function createErasureRequest(ports: ErasureRequestPorts) {
  let reserved = false;
  let mayHaveStarted = false;
  let lastCredential: string | null = null;

  async function attempt(): Promise<ErasureOutcome> {
    const fallback = mayHaveStarted ? lastCredential : null;
    let current: string | null = null;
    try {
      current = await ports.credential();
    } catch {
      if (!fallback) return { kind: 'failed', mayHaveStarted };
    }
    const credential = current ?? fallback;
    if (!credential) return { kind: 'signed-out', mayHaveStarted };
    lastCredential = credential;
    const result = await ports.send(credential);
    if (result.kind === 'unauthorized') return { kind: 'signed-out', mayHaveStarted };
    if (result.kind === 'accepted' && isReceiptToken(result.receiptToken))
      return { kind: 'accepted', receiptToken: result.receiptToken };
    mayHaveStarted = true;
    return { kind: 'failed', mayHaveStarted };
  }

  async function run(): Promise<ErasureOutcome> {
    const outcome = await attempt();
    if (outcome.kind === 'accepted') ports.open(outcome.receiptToken);
    else reserved = false;
    return outcome;
  }

  return function requestErasure(): Promise<ErasureOutcome> | null {
    if (reserved) return null;
    reserved = true;
    return run();
  };
}
