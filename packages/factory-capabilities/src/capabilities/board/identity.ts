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

/** The whole projection except the dates that only restate when jobs were last confirmed, and
 * the versions derived from them. Anything not named here makes a revision when it changes. */
export function shown(projection: Omit<BoardRecord, 'history' | 'inputVersion'>) {
  const { snapshot, details } = projection;
  const { meta, entities } = snapshot;
  return {
    ...projection,
    snapshot: {
      ...snapshot,
      cursor: undefined,
      committedAt: undefined,
      meta: { ...meta, activity: { ...meta.activity, observedAt: undefined } },
      entities: {
        ...entities,
        sources: {
          ...entities.sources,
          [local]: { ...entities.sources[local], observedAt: undefined, version: undefined },
        },
        jobs: mapValues(entities.jobs, (job) => ({
          ...job,
          version: undefined,
          observation: job.observation && {
            ...job.observation,
            generation: undefined,
            sequence: undefined,
            attemptedAt: undefined,
            observedAt: undefined,
            failedAt: job.observation.failedAt !== undefined,
          },
        })),
      },
    },
    details: mapValues(details, (detail) => ({ ...detail, observedAt: undefined })),
  };
}

const mapValues = <T, R>(record: Readonly<Record<string, T>>, map: (value: T) => R) =>
  Object.fromEntries(Object.entries(record).map(([key, value]) => [key, map(value)]));
