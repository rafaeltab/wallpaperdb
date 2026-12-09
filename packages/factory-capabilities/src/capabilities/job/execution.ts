/** A settled run that still owns background work has not stopped: the provider
 * continues that work and wakes the worker when it ends. */
export function executionInProgress(execution: {
  readonly status: string;
  readonly backgroundTasks?: number;
}) {
  return ['completed', 'idle'].includes(execution.status) && (execution.backgroundTasks ?? 0) > 0;
}
