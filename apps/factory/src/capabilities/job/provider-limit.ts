import type { Delivery, StageEvidence } from './contract.js';
import * as messages from './messages.js';

/** Settled enough for an explicit maintainer action: idle, or held only by a provider limit
 * with no registered GitHub wait. */
export function settledForMaintainer(evidence: StageEvidence) {
  return (
    evidence.idle !== false ||
    (evidence.providerLimited !== undefined && !evidence.waitingForGitHub)
  );
}

/** A provider-limited stage is held until T3 or a maintainer resumes it.
 * The reset time is display-only and never schedules a Factory send. */
export function providerLimitedDelivery(
  delivery: Delivery,
  { resetAt }: NonNullable<StageEvidence['providerLimited']>
): Delivery {
  const reset =
    resetAt === undefined ? '' : messages.providerLimitResetAt(new Date(resetAt).toISOString());
  return {
    ...delivery,
    active: true,
    activity: 'provider-limited',
    progress: messages.providerLimitReached(reset),
  };
}
