import {
  type ActiveConfiguration,
  type BulkGenerationApi,
  BulkGenerationError,
  type PlanReference,
  type PlanScope,
  type PlanView,
  type RunReference,
  type RunState,
  type RunView,
  type TargetSummary,
} from '../index';

const assetUrl = import.meta.env.VITE_ASSET_URL || '/asset';
const problems: Record<string, string> = {
  'invalid-request': 'The request was not accepted. Check the scope and try again.',
  'idempotency-conflict': 'This submission was already used for another plan. Submit again.',
  'configuration-changed': 'The active configuration changed. Reload the dashboard and plan again.',
  'unknown-asset-type': 'One of the Asset types is not configured.',
  'plan-not-found': 'This plan does not exist.',
  'plan-not-ready': 'This plan is still planning. Start it once it is ready.',
  'overlapping-run':
    'An unfinished run already covers some of these Assets. Start this plan after it finishes.',
  'run-not-found': 'This run does not exist.',
  'run-finished': 'This run already finished.',
  'needs-replan':
    'The configuration changed since this run was planned. Plan and start its Assets again.',
};
const runStates: readonly RunState[] = [
  'planned',
  'running',
  'pausing',
  'paused',
  'needs-replan',
  'completed',
  'completed-with-failures',
];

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
    ...(value.runId === undefined ? {} : { runId: text(value.runId) }),
    targets: value.targets.map(summary),
    ...(value.nextCursor === undefined ? {} : { nextCursor: text(value.nextCursor) }),
  };
}
function runReference(input: unknown): RunReference {
  const value = record(input);
  const state = runStates.find((item) => item === value.state);
  if (!state) throw new Error('Invalid bulk generation response');
  return {
    runId: text(value.runId),
    planId: text(value.planId),
    revision: text(value.revision),
    highWaterMark: count(value.highWaterMark),
    scope: scope(value.scope),
    state,
    createdAt: text(value.createdAt),
    ...(value.finishedAt === undefined ? {} : { finishedAt: text(value.finishedAt) }),
  };
}
const list = (value: unknown) => {
  if (!Array.isArray(value)) throw new Error('Invalid bulk generation response');
  return value.map(record);
};
function failure(input: unknown): RunView['failures'][number]['failure'] {
  const value = record(input);
  if (value.kind === 'exhausted') return { kind: 'exhausted' };
  if (value.kind !== 'targets') throw new Error('Invalid bulk generation response');
  return {
    kind: 'targets',
    targets: list(value.targets).map((item) => ({
      target: text(item.target),
      reason: text(item.reason),
    })),
  };
}
function runView(input: unknown): RunView {
  const value = record(input);
  const progress = record(value.progress);
  if (value.recovery !== undefined && value.recovery !== 'new-scoped-plan')
    throw new Error('Invalid bulk generation response');
  return {
    ...runReference(value),
    activeRevision: value.activeRevision === null ? null : text(value.activeRevision),
    cursor: count(value.cursor),
    progress: {
      assets: count(progress.assets),
      dispatched: count(progress.dispatched),
      skipped: count(progress.skipped),
      running: count(progress.running),
      completed: count(progress.completed),
      failed: count(progress.failed),
    },
    running: list(value.running).map((item) => ({
      assetId: text(item.assetId),
      dispatchedAt: text(item.dispatchedAt),
    })),
    failures: list(value.failures).map((item) => ({
      assetId: text(item.assetId),
      failedAt: text(item.failedAt),
      failure: failure(item.failure),
    })),
    ...(value.recovery ? { recovery: value.recovery } : {}),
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

async function control(runId: string, operation: 'pause' | 'resume', idempotencyKey: string) {
  return runReference(
    await request(`/bulk-generation/runs/${encodeURIComponent(runId)}/${operation}`, {
      method: 'POST',
      headers: new Headers({ 'Idempotency-Key': idempotencyKey }),
    })
  );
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
    async startPlan(planId, idempotencyKey) {
      return runReference(
        await request(`/bulk-generation/plans/${encodeURIComponent(planId)}/start`, {
          method: 'POST',
          headers: new Headers({ 'Idempotency-Key': idempotencyKey }),
        })
      );
    },
    async pauseRun(runId, idempotencyKey) {
      return control(runId, 'pause', idempotencyKey);
    },
    async resumeRun(runId, idempotencyKey) {
      return control(runId, 'resume', idempotencyKey);
    },
    async run(runId, signal) {
      return runView(
        await request(`/bulk-generation/runs/${encodeURIComponent(runId)}`, { signal })
      );
    },
  };
}
