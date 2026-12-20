/** A run executes one ready plan. It is `planned` until it dispatches its first page, and
 * finishes `completed-with-failures` when any file failed terminally. A paused run dispatches
 * nothing: it is `pausing` until its running files finish, then `paused`. Activating another
 * materialization revision moves an unfinished run to `needs-replan` for good; it dispatches
 * nothing more, and a new plan and start replace it. */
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
/** Only these runs dispatch pages. */
export const dispatchingRunStates = ['planned', 'running'] as const satisfies readonly RunState[];
/** Runs that may still dispatch, so overlapping starts wait for them and activating another
 * revision replaces them. */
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
/** Whether a run in this state dispatches pages. */
export const dispatches = (state: string) => within(dispatchingRunStates, state);
/** Whether a run in this state finished for good. */
export const finished = (state: string) => within(finishedRunStates, state);
/** Where pausing or resuming moves an unfinished run: its next state, `unchanged`, or
 * `needs-replan` when the run was replaced and never moves again. Pausing waits for `running`
 * files; resuming a run that never dispatched plans it again. */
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
