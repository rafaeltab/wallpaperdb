import type { ScheduleSnapshot } from '../observe/index.js';
import { local } from './context.js';
import type { BoardRecord } from './contract.js';

/** The projection inputs, without the values that only restate the current time. */
export function stable(input: ScheduleSnapshot) {
  return {
    ...input,
    jobs: input.jobs.map((j) => (j.kind === 'job' ? { ...j, elapsedMs: undefined } : j)),
    observations: { ...input.observations, ageMs: undefined, state: undefined },
    threads: input.threads
      ? { ...input.threads, ageMs: undefined, stale: undefined, state: undefined }
      : undefined,
  };
}

/** Everything a revision shows, without the times at which its jobs were last confirmed. */
export function shown({
  snapshot,
  details,
  ...targets
}: Omit<BoardRecord, 'history' | 'inputVersion'>) {
  const { cursor: _cursor, committedAt: _committedAt, meta, entities } = snapshot;
  return {
    ...targets,
    meta: { ...meta, activity: { ...meta.activity, observedAt: undefined } },
    entities: {
      ...entities,
      sources: {
        ...entities.sources,
        [local]: { ...entities.sources[local], observedAt: undefined, version: undefined },
      },
      jobs: Object.values(entities.jobs).map(({ version: _version, observation, ...job }) => ({
        ...job,
        observation: {
          failing: observation?.failedAt !== undefined,
          error: observation?.error,
        },
      })),
    },
    details: Object.fromEntries(
      Object.entries(details).map(([id, detail]) => [id, { ...detail, observedAt: undefined }])
    ),
  };
}
