import { isReceiptToken } from './receipt';

export type ErasureRequestResult =
  | { readonly kind: 'accepted'; readonly receiptToken: unknown }
  | { readonly kind: 'unauthorized' }
  /** No usable answer arrived, so the erasure may have started. */
  | { readonly kind: 'unconfirmed' };

export type ErasureOutcome =
  | { readonly kind: 'accepted'; readonly receiptToken: string }
  | { readonly kind: 'failed'; readonly mayHaveStarted: boolean }
  | { readonly kind: 'signed-out'; readonly mayHaveStarted: boolean };

export interface ErasureRequestPorts {
  send(credential: string): Promise<ErasureRequestResult>;
  open(receiptToken: string): void;
}

/** What a later page visit still shows of an outcome. */
export function laterOutcome(
  outcome: ErasureOutcome | null,
  signedIn: boolean
): ErasureOutcome | null {
  if (!outcome || outcome.kind === 'accepted') return outcome;
  if (!outcome.mayHaveStarted) return null;
  return signedIn ? { kind: 'failed', mayHaveStarted: true } : outcome;
}

/** A credential of the User who confirmed, or null when that User is no longer signed in. */
type CurrentCredential = () => Promise<string | null>;

export const confirmationPhrase = 'delete my account';
export const isConfirmed = (typed: string) =>
  typed.trim().replace(/\s+/g, ' ').toLowerCase() === confirmationPhrase;

/**
 * The erasure ends the session, so a repeat can find no current credential. The last one usually
 * still works for a moment, and it is the only way left to get a receipt.
 */
export function createErasureRequest(ports: ErasureRequestPorts) {
  let reserved = false;
  let mayHaveStarted = false;
  let lastCredential: string | null = null;

  async function attempt(currentCredential: CurrentCredential): Promise<ErasureOutcome> {
    const fallback = mayHaveStarted ? lastCredential : null;
    let current: string | null = null;
    try {
      current = await currentCredential();
    } catch {
      if (!fallback) return { kind: 'failed', mayHaveStarted };
    }
    const credential = current ?? fallback;
    if (!credential) return { kind: 'signed-out', mayHaveStarted };
    lastCredential = null;
    const result = await ports.send(credential);
    if (result.kind === 'unauthorized') return { kind: 'signed-out', mayHaveStarted };
    if (result.kind === 'accepted' && isReceiptToken(result.receiptToken))
      return { kind: 'accepted', receiptToken: result.receiptToken };
    mayHaveStarted = true;
    lastCredential = credential;
    return { kind: 'failed', mayHaveStarted };
  }

  async function run(currentCredential: CurrentCredential): Promise<ErasureOutcome> {
    try {
      const outcome = await attempt(currentCredential);
      if (outcome.kind === 'accepted') ports.open(outcome.receiptToken);
      return outcome;
    } finally {
      reserved = false;
    }
  }

  return function requestErasure(
    currentCredential: CurrentCredential
  ): Promise<ErasureOutcome> | null {
    if (reserved) return null;
    reserved = true;
    return run(currentCredential);
  };
}
