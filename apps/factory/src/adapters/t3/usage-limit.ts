/** The owning lineage is provider-limited until T3 or a maintainer resumes it. */
export interface ProviderLimited {
  readonly kind: 'provider-limited';
  /** Display-only reset time read from T3's usage-limit notice, when it parses. */
  readonly resetAt?: number;
  /** Some owner also has a registered GitHub wait, so the lineage is not settledForReads. */
  readonly waiting?: true;
}
export type LineageActivity = 'idle' | 'waiting' | 'busy' | ProviderLimited;

interface ActivityItem {
  readonly itemId: string;
  readonly sourceThreadId: string;
  readonly runId?: string | null;
  readonly type: string;
  readonly status: string;
  readonly title?: string | null;
}

/** A latest run that failed with T3's usage-limit error item. Older limited runs never apply. */
function providerLimit(
  items: readonly ActivityItem[],
  owner: string,
  latestRunId: string | null
): ProviderLimited | undefined {
  const run = items.filter((item) => item.sourceThreadId === owner && item.runId === latestRunId);
  if (!latestRunId || !run.some(isUsageLimitFailure)) return undefined;
  const resets = run.flatMap((item) => (item.type === 'system_notice' ? noticeReset(item) : []));
  return resets.length
    ? { kind: 'provider-limited', resetAt: Math.max(...resets) }
    : { kind: 'provider-limited' };
}

/** One settledForReads owner's activity: its provider limit outranks its GitHub wait. */
export function ownerActivity(
  items: readonly ActivityItem[],
  owner: string,
  latestRunId: string | null,
  waiting: boolean
): LineageActivity {
  const limit = providerLimit(items, owner, latestRunId);
  if (!limit) return waiting ? 'waiting' : 'idle';
  return waiting ? { ...limit, waiting: true } : limit;
}

/** Settled for read-only decisions and explicit maintainer sends: idle, or provider-limited
 * without a registered GitHub wait. Automatic sends still require 'idle'. */
export function settledForReads(activity: LineageActivity) {
  return activity === 'idle' || (typeof activity === 'object' && !activity.waiting);
}

/** Combine settledForReads lineage owners: busy wins, then a provider limit, then a GitHub wait. */
export function combineActivity(current: LineageActivity, next: LineageActivity): LineageActivity {
  if (current === 'busy' || next === 'busy') return 'busy';
  const waiting = isWaiting(current) || isWaiting(next);
  if (typeof current !== 'object' && typeof next !== 'object') return waiting ? 'waiting' : 'idle';
  const limit = laterLimit(current, next);
  return waiting ? { ...limit, waiting: true } : limit;
}

function laterLimit(
  current: Exclude<LineageActivity, 'busy'>,
  next: Exclude<LineageActivity, 'busy'>
): ProviderLimited {
  if (typeof current !== 'object') return next as ProviderLimited;
  if (typeof next !== 'object') return current;
  return (next.resetAt ?? -1) > (current.resetAt ?? -1) ? next : current;
}

function isWaiting(activity: LineageActivity) {
  return activity === 'waiting' || (typeof activity === 'object' && activity.waiting === true);
}

function isUsageLimitFailure(item: ActivityItem) {
  return item.type === 'error' && item.status === 'failed' && item.title === 'Usage limit reached';
}

function noticeReset(item: ActivityItem): number[] {
  let id: string;
  try {
    id = decodeURIComponent(item.itemId);
  } catch {
    return [];
  }
  const seconds = /usage-limit:.*:(\d+)$/.exec(id)?.[1];
  const resetAt = Number(seconds) * 1000;
  return seconds && Number.isSafeInteger(resetAt) ? [resetAt] : [];
}
