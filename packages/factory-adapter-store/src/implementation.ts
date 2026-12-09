import { saveStageControl } from './control.js';
import { saveHandback } from './handback.js';
import { createHash } from 'node:crypto';
import {
  publisher,
  requiredRecord,
  acquireCycle,
  records,
  stateConnection,
} from '@wallpaperdb/factory-platform';
import { and, eq, like, sql } from 'drizzle-orm';
import { Effect, Option } from 'effect';
import { z } from 'zod';
import {
  intentSchema,
  stageSchema,
  waitSchema,
  controlSchema,
  scheduleSchema,
} from '@wallpaperdb/factory-platform';
import {
  type Intent,
  type JobStore,
  type StageRequest,
  Unavailable,
} from '@wallpaperdb/factory-capabilities/job';
import { initialScheduleState } from '@wallpaperdb/factory-capabilities/plan';

const code = (cause: unknown, expected: string) =>
  cause instanceof Error && 'code' in cause && cause.code === expected;
/** SQLite immutable records preserve reservations and revision CAS before external effects. */
export function fileStore(directory: string): JobStore {
  const effect = <A>(operation: string, work: () => Promise<A>) =>
    Effect.tryPromise({ try: work, catch: (cause) => new Unavailable({ operation, cause }) }).pipe(
      Effect.tapError((error) => Effect.logError(error)),
      Effect.withSpan(`factory.store.${operation}`)
    );
  const publish = publisher(directory);
  const readWait = async () => {
    let latest = null;
    for (let revision = 0; ; revision++) {
      try {
        latest = waitSchema.parse(await requiredRecord(directory, `wait-${revision}.json`));
      } catch (cause) {
        if (code(cause, 'ENOENT')) return latest;
        throw cause;
      }
    }
  };
  const readControl = async () => {
    let latest: import('@wallpaperdb/factory-capabilities/job').Control = {
      revision: -1,
      cancelled: false,
      claimed: [],
    };
    for (let revision = 0; ; revision++) {
      try {
        latest = controlSchema.parse(await requiredRecord(directory, `control-${revision}.json`));
      } catch (cause) {
        if (code(cause, 'ENOENT')) return latest;
        throw cause;
      }
    }
  };
  const saveControl = async (
    state: import('@wallpaperdb/factory-capabilities/job').Control,
    stage?: StageRequest
  ) => {
    const current = await readControl();
    if (current.released || state.revision !== current.revision + 1) return false;
    return stage
      ? saveStageControl(directory, state, stage)
      : publish(`control-${state.revision}.json`, controlSchema.parse(state));
  };
  return {
    readControl: () => effect('read-control', readControl),
    saveControl: (state, stage) => effect('save-control', () => saveControl(state, stage)),
    readWait: () => effect('read-wait', readWait),
    saveWait: (state) =>
      effect('save-wait', async () => {
        const current = await readWait();
        if (state.revision !== (current?.revision ?? -1) + 1) return false;
        return publish(`wait-${state.revision}.json`, waitSchema.parse(state));
      }),
    bindRun: (request, runId) =>
      effect('bind-run', async () => {
        const key = createHash('sha256').update(runId).digest('hex');
        const name = `stage-${request.index}-run-${key}.json`;
        await publish(name, { ...stageSchema.parse(request), runId });
        const saved = stageSchema
          .extend({ runId: z.string().min(1) })
          .parse(await requiredRecord(directory, name));
        return saved.runId === runId;
      }),
    readStage: (index) =>
      effect('read-stage', async () => {
        try {
          return stageSchema.parse(await requiredRecord(directory, `stage-${index}.json`));
        } catch (cause) {
          if (code(cause, 'ENOENT')) return null;
          throw cause;
        }
      }),
    saveStage: (request) =>
      effect('save-stage', () =>
        publish(`stage-${request.index}.json`, stageSchema.parse(request))
      ),
    claimStage: (index) =>
      effect('claim-stage', async () => {
        // Existing pre-question delivery claims remain authoritative.
        try {
          await requiredRecord(directory, `stage-${index}-claimed.json`);
          return false;
        } catch (cause) {
          if (!code(cause, 'ENOENT')) throw cause;
        }
        for (;;) {
          const state = await readControl();
          if (
            state.cancelled ||
            state.released ||
            state.retirement ||
            state.dependencyRecovery ||
            state.claimed.includes(index)
          )
            return false;
          if (
            await saveControl({
              ...state,
              revision: state.revision + 1,
              claimed: [...state.claimed, index],
            })
          )
            return true;
        }
      }),
    read: () =>
      effect('read', async () => {
        try {
          return intentSchema.parse(await requiredRecord(directory, 'intent.json'));
        } catch (cause) {
          if (code(cause, 'ENOENT')) return null;
          throw cause;
        }
      }),
    reserve: (intent: Intent) =>
      effect('reserve', () => publish('intent.json', intentSchema.parse(intent))),
    launchClaim: () =>
      effect('read-launch-claim', async () => {
        try {
          const claim = z
            .object({ version: z.literal(1), disposition: z.literal('rejected').optional() })
            .parse(await requiredRecord(directory, 'launch-claimed.json'));
          return claim.disposition ?? 'claimed';
        } catch (cause) {
          if (code(cause, 'ENOENT')) return 'unclaimed';
          throw cause;
        }
      }),
    claimLaunch: (disposition) =>
      effect('claim-launch', () => publish('launch-claimed.json', { version: 1, disposition })),
  };
}

export function fileScheduleStore(
  directory: string
): import('@wallpaperdb/factory-capabilities/plan').ScheduleStore & {
  revision: Effect.Effect<number, Unavailable>;
} {
  const publish = publisher(directory);
  const effect = <A>(operation: string, work: () => Promise<A>) =>
    Effect.tryPromise({ try: work, catch: (cause) => new Unavailable({ operation, cause }) }).pipe(
      Effect.tapError((error) => Effect.logError(error)),
      Effect.withSpan('factory.store.schedule')
    );
  const read = async () => {
    let latest = initialScheduleState;
    for (let revision = 0; ; revision++) {
      try {
        latest = scheduleSchema.parse(await requiredRecord(directory, `schedule-${revision}.json`));
      } catch (cause) {
        if (code(cause, 'ENOENT')) return latest;
        throw cause;
      }
    }
  };
  return {
    revision: Effect.try({
      try: () =>
        stateConnection(
          directory,
          (db, namespace) =>
            db
              .select({
                value: sql<
                  number | null
                >`max(cast(substr(${records.name}, ${'schedule-'.length + 1}) as integer))`,
              })
              .from(records)
              .where(and(eq(records.namespace, namespace), like(records.name, 'schedule-%.json')))
              .get()?.value ?? initialScheduleState.revision
        ),
      catch: (cause) => new Unavailable({ operation: 'read-schedule-revision', cause }),
    }).pipe(Effect.withSpan('factory.store.read-schedule-revision')),
    withCycle: (work) =>
      Effect.acquireUseRelease(
        Effect.tryPromise({
          try: (signal) => acquireCycle(directory, signal),
          catch: (cause) => new Unavailable({ operation: 'execution-cycle-lock', cause }),
        }),
        (lease) =>
          lease
            ? Effect.raceFirst(
                Effect.map(work, Option.some),
                Effect.tryPromise({
                  try: () => lease.lost,
                  catch: (cause) =>
                    new Unavailable({ operation: 'execution-cycle-ownership-lost', cause }),
                })
              )
            : Effect.succeed(Option.none()),
        (lease) => (lease ? Effect.promise(() => lease.release()) : Effect.void)
      ).pipe(
        Effect.tapError((error) => Effect.logError(error)),
        Effect.withSpan('factory.store.execution-cycle')
      ),
    read: () => effect('read-schedule', read),
    save: (state, guards) =>
      effect('save-schedule', async () => {
        if (guards?.length) return saveHandback(directory, state, guards);
        if (state.revision !== (await read()).revision + 1) return false;
        return publish(`schedule-${state.revision}.json`, scheduleSchema.parse(state));
      }),
  };
}
