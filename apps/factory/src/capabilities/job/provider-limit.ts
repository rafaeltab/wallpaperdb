import type { Delivery, StageEvidence } from './contract.js';

/** Settled enough for an explicit maintainer action: idle, or held only by a provider limit. */
export function settledForMaintainer(evidence: StageEvidence) {
  return evidence.idle !== false || evidence.providerLimited !== undefined;
}

/** A provider-limited stage is held until T3 or a maintainer resumes it.
 * The reset time is display-only and never schedules a Factory send. */
export function providerLimitedDelivery(
  delivery: Delivery,
  { resetAt }: NonNullable<StageEvidence['providerLimited']>
): Delivery {
  const reset = resetAt === undefined ? '' : ` Resets at ${new Date(resetAt).toISOString()}.`;
  return {
    ...delivery,
    active: true,
    activity: 'provider-limited',
    progress: `Provider usage limit reached.${reset} Held until T3 or a maintainer resumes the owning thread.`,
  };
}
