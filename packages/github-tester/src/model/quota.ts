import type { QuotaSetting, QuotaSnapshot } from '../contract.js';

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

/** Every resource GitHub's rate limit endpoint reports, with the quota it grants a user token. */
const grantedQuota: readonly (readonly [resource: string, limit: number, windowSeconds: number])[] =
  [
    ['core', 5000, hour],
    ['search', 30, minute],
    ['graphql', 5000, hour],
    ['integration_manifest', 5000, hour],
    ['source_import', 100, minute],
    ['code_scanning_autofix', 10, minute],
    ['actions_runner_registration', 10000, hour],
    ['scim', 15000, hour],
    ['dependency_snapshots', 100, minute],
    ['dependency_sbom', 100, minute],
    ['audit_log', 1750, hour],
    ['audit_log_streaming', 15, hour],
    ['code_search', 10, minute],
    ['copilot_usage_records', 1750, hour],
    ['enterprise_token_inventory', 1750, hour],
  ];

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

  for (const [resource, limit, windowSeconds] of grantedQuota)
    open(resource, { limit, windowSeconds });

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
