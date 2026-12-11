import type { QuotaSetting, QuotaSnapshot } from './contract.js';

interface Window {
  limit: number;
  used: number;
  resetAtSeconds: number;
  readonly windowSeconds: number;
}

export interface QuotaLedger {
  set(resource: string, quota: QuotaSetting): void;
  /** `null` when the resource has fewer points left than the request costs. */
  charge(resource: string, cost: number): QuotaSnapshot | null;
  snapshot(resource: string): QuotaSnapshot;
  snapshots(): Record<string, QuotaSnapshot>;
}

const hour = 3600;
const minute = 60;

export function createQuotaLedger(nowMs: () => number): QuotaLedger {
  const windows = new Map<string, Window>();
  const nowSeconds = () => Math.floor(nowMs() / 1000);

  function open(resource: string, quota: QuotaSetting, previous?: Window) {
    const remaining = quota.remaining ?? quota.limit;
    if (!(remaining >= 0 && remaining <= quota.limit)) {
      throw new RangeError(
        `The ${resource} quota cannot have ${remaining} of ${quota.limit} left.`
      );
    }
    const windowSeconds = quota.windowSeconds ?? previous?.windowSeconds ?? hour;
    windows.set(resource, {
      limit: quota.limit,
      used: quota.limit - remaining,
      resetAtSeconds: nowSeconds() + windowSeconds,
      windowSeconds,
    });
  }

  function current(resource: string): Window {
    const window = windows.get(resource);
    if (!window) throw new Error(`The GitHub tester has no quota for the ${resource} resource.`);
    if (nowSeconds() >= window.resetAtSeconds) {
      window.used = 0;
      window.resetAtSeconds = nowSeconds() + window.windowSeconds;
    }
    return window;
  }

  function snapshot(resource: string): QuotaSnapshot {
    const { limit, used, resetAtSeconds } = current(resource);
    return { resource, limit, used, remaining: limit - used, resetAtSeconds };
  }

  open('core', { limit: 5000, windowSeconds: hour });
  open('search', { limit: 30, windowSeconds: minute });
  open('graphql', { limit: 5000, windowSeconds: hour });

  return {
    set: (resource, quota) => open(resource, quota, windows.get(resource)),
    charge(resource, cost) {
      const window = current(resource);
      if (window.limit - window.used < cost) return null;
      window.used += cost;
      return snapshot(resource);
    },
    snapshot,
    snapshots: () =>
      Object.fromEntries([...windows.keys()].map((resource) => [resource, snapshot(resource)])),
  };
}
