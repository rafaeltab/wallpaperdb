/** The owning lineage is provider-limited until T3 or a maintainer resumes it. */
export interface ProviderLimited {
  readonly kind: 'provider-limited';
  /** Display-only reset time read from T3's usage-limit notice, when it parses. */
  readonly resetAt?: number;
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
export function providerLimit(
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

/** One settled owner's activity: its provider limit outranks its GitHub wait. */
export function ownerActivity(
  items: readonly ActivityItem[],
  owner: string,
  latestRunId: string | null,
  waiting: boolean
): LineageActivity {
  return providerLimit(items, owner, latestRunId) ?? (waiting ? 'waiting' : 'idle');
}

/** Combine settled lineage owners: busy wins, then a provider limit, then a GitHub wait. */
export function combineActivity(current: LineageActivity, next: LineageActivity): LineageActivity {
  if (current === 'busy' || next === 'busy') return 'busy';
  if (typeof current === 'object' && typeof next === 'object')
    return (next.resetAt ?? -1) > (current.resetAt ?? -1) ? next : current;
  if (typeof current === 'object') return current;
  if (typeof next === 'object') return next;
  return current === 'waiting' || next === 'waiting' ? 'waiting' : 'idle';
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
