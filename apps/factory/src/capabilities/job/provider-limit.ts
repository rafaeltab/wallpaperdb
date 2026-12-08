import type { Delivery, StageEvidence } from './contract.js';

/** A stage stalled on a provider usage limit waits for T3 or a maintainer to resume it.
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
    progress: `Provider usage limit reached.${reset} Waiting for T3 or a maintainer to resume the owning thread.`,
  };
}
