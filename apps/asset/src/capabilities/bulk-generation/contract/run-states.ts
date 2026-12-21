export const runStates = [
  'planned',
  'running',
  'pausing',
  'paused',
  'needs-replan',
  'completed',
  'completed-with-failures',
] as const;
export type RunState = (typeof runStates)[number];
export const dispatchingRunStates = ['planned', 'running'] as const satisfies readonly RunState[];
/** States that still block overlapping starts and transition to `needs-replan` on revision change. */
export const blockingRunStates = [
  ...dispatchingRunStates,
  'pausing',
  'paused',
] as const satisfies readonly RunState[];
export const finishedRunStates = [
  'completed',
  'completed-with-failures',
] as const satisfies readonly RunState[];
const within = (states: readonly string[], state: string) => states.includes(state);
export const dispatches = (state: string) => within(dispatchingRunStates, state);
export const finished = (state: string) => within(finishedRunStates, state);
export function controlTransition(
  operation: 'pause' | 'resume',
  run: { readonly state: RunState; readonly cursor: number; readonly dispatched: number },
  running: boolean
): RunState | 'unchanged' | 'needs-replan' {
  if (run.state === 'needs-replan') return 'needs-replan';
  const dispatching = dispatches(run.state);
  if (operation === 'pause') {
    if (!dispatching) return 'unchanged';
    return running ? 'pausing' : 'paused';
  }
  if (dispatching) return 'unchanged';
  return run.cursor > 0 || run.dispatched > 0 ? 'running' : 'planned';
}
