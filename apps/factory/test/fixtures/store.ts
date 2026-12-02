import { Effect } from 'effect';
import type { Intent, JobStore } from '../../src/capabilities/job/index.js';
export function controlledStore(): JobStore {
  let intent: Intent | null = null;
  let launch: 'unclaimed' | 'claimed' | 'rejected' = 'unclaimed';
  let control: import('../../src/capabilities/job/index.js').Control = {
    revision: -1,
    cancelled: false,
    claimed: [],
  };
  let wait: import('../../src/capabilities/job/index.js').WaitState | null = null;
  const stages = new Map<number, import('../../src/capabilities/job/index.js').StageRequest>();
  const runs = new Map<string, string>();
  const claims = new Set<number>();
  return {
    readControl: () => Effect.sync(() => control),
    saveControl: (state, stage) =>
      Effect.sync(() => {
        if (control.released || state.revision !== control.revision + 1) return false;
        if (
          stage &&
          (stages.has(stage.index) ||
            JSON.stringify(state.reconciliation?.pending) !== JSON.stringify(stage))
        )
          return false;
        control = state;
        if (stage) stages.set(stage.index, stage);
        return true;
      }),
    readWait: () => Effect.sync(() => wait),
    saveWait: (state) =>
      Effect.sync(() => {
        if (state.revision !== (wait?.revision ?? -1) + 1) return false;
        wait = state;
        return true;
      }),
    bindRun: (request, runId) =>
      Effect.sync(() => {
        const key = `${request.index}:${runId}`;
        const existing = runs.get(key);
        if (existing) return existing === runId;
        runs.set(key, runId);
        return true;
      }),
    readStage: (index) => Effect.sync(() => stages.get(index) ?? null),
    saveStage: (request) =>
      Effect.sync(() => {
        if (stages.has(request.index)) return false;
        stages.set(request.index, request);
        return true;
      }),
    claimStage: (index) =>
      Effect.sync(() => {
        if (
          control.cancelled ||
          control.released ||
          control.retirement ||
          control.dependencyRecovery ||
          claims.has(index)
        )
          return false;
        claims.add(index);
        control = {
          ...control,
          revision: control.revision + 1,
          claimed: [...control.claimed, index],
        };
        return true;
      }),
    read: () => Effect.succeed(intent),
    reserve: (value) =>
      Effect.sync(() => {
        if (intent) return false;
        intent = value;
        return true;
      }),
    launchClaim: () => Effect.sync(() => launch),
    claimLaunch: (disposition) =>
      Effect.sync(() => {
        if (launch !== 'unclaimed') return false;
        launch = disposition ?? 'claimed';
        return true;
      }),
  };
}
