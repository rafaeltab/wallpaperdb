import {
  type ActiveConfiguration,
  type BulkGenerationApi,
  BulkGenerationError,
  type PlanReference,
  type PlanScope,
  type PlanView,
  type TargetSummary,
} from '../index';

const assetUrl = import.meta.env.VITE_ASSET_URL || '/asset';
const problems: Record<string, string> = {
  'invalid-request': 'The request was not accepted. Check the scope and try again.',
  'idempotency-conflict': 'This submission was already used for another plan. Submit again.',
  'configuration-changed': 'The active configuration changed. Reload the dashboard and plan again.',
  'unknown-asset-type': 'One of the Asset types is not configured.',
  'plan-not-found': 'This plan does not exist.',
};

function record(input: unknown): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input))
    throw new Error('Invalid bulk generation response');
  return Object.fromEntries(Object.entries(input));
}
const text = (value: unknown) => {
  if (typeof value !== 'string') throw new Error('Invalid bulk generation response');
  return value;
};
const count = (value: unknown) => {
  if (typeof value !== 'number' || !Number.isInteger(value))
    throw new Error('Invalid bulk generation response');
  return value;
};
const texts = (value: unknown) => {
  if (!Array.isArray(value)) throw new Error('Invalid bulk generation response');
  return value.map(text);
};
function scope(input: unknown): PlanScope {
  const value = record(input);
  return 'assetTypes' in value
    ? { assetTypes: texts(value.assetTypes) }
    : { assetIds: texts(value.assetIds) };
}
function reference(input: unknown): PlanReference {
  const value = record(input);
  return {
    planId: text(value.planId),
    revision: text(value.revision),
    highWaterMark: count(value.highWaterMark),
    scope: scope(value.scope),
    createdAt: text(value.createdAt),
  };
}
function summary(input: unknown): TargetSummary {
  const value = record(input);
  if (typeof value.configured !== 'boolean') throw new Error('Invalid bulk generation response');
  return {
    assetType: text(value.assetType),
    target: text(value.target),
    configured: value.configured,
    applicable: count(value.applicable),
    new: count(value.new),
    unchanged: count(value.unchanged),
    retired: count(value.retired),
  };
}
function view(input: unknown): PlanView {
  const value = record(input);
  const { state, readiness } = value;
  if (
    (state !== 'planning' && state !== 'planned') ||
    (readiness !== 'planning' && readiness !== 'ready' && readiness !== 'stale') ||
    !Array.isArray(value.targets)
  )
    throw new Error('Invalid bulk generation response');
  return {
    ...reference(value),
    state,
    readiness,
    activeRevision: value.activeRevision === null ? null : text(value.activeRevision),
    assets: count(value.assets),
    ...(value.plannedAt === undefined ? {} : { plannedAt: text(value.plannedAt) }),
    targets: value.targets.map(summary),
    ...(value.nextCursor === undefined ? {} : { nextCursor: text(value.nextCursor) }),
  };
}
function configuration(input: unknown): ActiveConfiguration {
  const value = record(input);
  if (!Array.isArray(value.assetTypes)) throw new Error('Invalid bulk generation response');
  return {
    revision: text(value.revision),
    assetTypes: value.assetTypes.map((item) => {
      const type = record(item);
      return { assetType: text(type.assetType), targets: count(type.targets) };
    }),
  };
}

async function request(path: string, init: RequestInit = {}) {
  const response = await fetch(`${assetUrl}${path}`, init);
  if (response.ok) return response.json();
  const problem: unknown = await response.json().catch(() => undefined);
  const type =
    typeof problem === 'object' && problem !== null ? Reflect.get(problem, 'type') : undefined;
  const name = typeof type === 'string' ? type.split('/').pop()?.replace(/\.md$/, '') : undefined;
  const message = name ? problems[name] : undefined;
  if (message) throw new BulkGenerationError(message);
  throw new Error(`Bulk generation request failed with status ${response.status}`);
}

export function browserBulkGenerationApi(): BulkGenerationApi {
  return {
    async configuration(signal) {
      return configuration(await request('/bulk-generation/configuration', { signal }));
    },
    async createPlan(planScope, idempotencyKey) {
      return reference(
        await request('/bulk-generation/plans', {
          method: 'POST',
          headers: new Headers({
            'Content-Type': 'application/json',
            'Idempotency-Key': idempotencyKey,
          }),
          body: JSON.stringify(planScope),
        })
      );
    },
    async plan(planId, after, signal) {
      const query = after ? `?${new URLSearchParams({ after })}` : '';
      return view(
        await request(`/bulk-generation/plans/${encodeURIComponent(planId)}${query}`, { signal })
      );
    },
  };
}
