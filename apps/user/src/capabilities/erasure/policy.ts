import type { ProfilePrincipal, ProfileRejection } from '../profile/index.js';
import type { ErasureReceipt, LedgerEntry, ReplayOutcome } from './contract.js';
import * as messages from './messages.js';

const DAY_MS = 86_400_000;
/** Outlasts the session tokens of a deleted identity. */
const FENCE_MS = 14 * DAY_MS;
/** Counts from completion, so an unfinished receipt stays until its erasure is done. */
const RECEIPT_MS = 14 * DAY_MS;
/** An entry lives for 21 days. The last day is left for a replay that is still running. */
const MAX_RESTORE_AGE_MS = 20 * DAY_MS;
/** Far below the 21 days that an entry lives, so an open erasure never leaves the ledger. */
export const LEDGER_RENEWAL_MS = DAY_MS;
export const LEASE_MS = 60_000;
const MAX_RETRY_MS = 3_600_000;
/** A stored command normally gets its answer within seconds. */
const FIRST_REPEAT_MS = 60_000;
/** Low enough that a stream with a 7-day limit always holds the command, and high enough that a long
 * outage doesn't fill it. */
const MAX_REPEAT_MS = 6 * 3_600_000;
export const RETRY_MS = 30_000;
/** A refusal lasts until an operator changes the owner's configuration. */
export const REFUSED_RETRY_MS = 3_600_000;
export const POLL_MS = 1_000;
export const WAIT_MS = 600_000;
export const BATCH = 100;

export function authorizeErasureRequest(
  principal: ProfilePrincipal
): { readonly _tag: 'Authorized'; readonly profileId: string } | ProfileRejection {
  if (!principal.profileId)
    return {
      _tag: 'Rejected',
      reason: 'unauthorized',
      message: messages.authenticationRequired,
    };
  return { _tag: 'Authorized', profileId: principal.profileId };
}

export const receiptCutoff = (at: Date) => new Date(at.getTime() - RECEIPT_MS);

export const visibleReceipt = (receipt: ErasureReceipt | null, now: Date): ErasureReceipt | null =>
  receipt?.completedAt && receipt.completedAt <= receiptCutoff(now) ? null : receipt;

export const fenceExpiry = (nowMs: number) => new Date(nowMs + FENCE_MS);

export const identityRetryDelay = (attempts: number) =>
  Math.min(MAX_RETRY_MS, 1_000 * 2 ** Math.min(attempts, 12));

export const commandRetryDelay = (sent: boolean, attempts: number) =>
  sent ? Math.min(MAX_REPEAT_MS, FIRST_REPEAT_MS * 2 ** Math.min(attempts, 12)) : RETRY_MS;

type RefusedReplay = Extract<ReplayOutcome, { _tag: 'Refused' }>;

export function validateReplayWindow(restoredTo: Date, startedAt: number): RefusedReplay | null {
  if (restoredTo.getTime() > startedAt) return { _tag: 'Refused', reason: 'restored-to-future' };
  if (restoredTo.getTime() < startedAt - MAX_RESTORE_AGE_MS)
    return { _tag: 'Refused', reason: 'restored-too-far-back' };
  return null;
}

export function validateLedgerCoverage(createdAt: Date, restoredTo: Date): RefusedReplay | null {
  return createdAt > restoredTo ? { _tag: 'Refused', reason: 'ledger-too-new' } : null;
}

export function deduplicateLedgerEntries(
  entries: readonly LedgerEntry[]
): Map<string, LedgerEntry> {
  const erasures = new Map<string, LedgerEntry>();
  for (const entry of entries) erasures.set(entry.profileId, entry);
  return erasures;
}
