import { and, eq } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import {
  records,
  stateConnection,
  intentSchema,
  controlSchema,
  scheduleSchema,
} from '@wallpaperdb/factory-platform';
import type { ScheduleState, ScheduleStore } from '@wallpaperdb/factory-capabilities/plan';

type Reader = Pick<BetterSQLite3Database, 'select'>;
type HandbackGuards = NonNullable<Parameters<ScheduleStore['save']>[1]>;
type Control = ReturnType<typeof controlSchema.parse>;
type HandbackOwner = { namespace: string; control: Control };

function resolveHandbackOwner(
  tx: Reader,
  intents: readonly (typeof records.$inferSelect)[],
  guard: HandbackGuards[number]
): HandbackOwner | undefined {
  const matches = intents.filter((record) => {
    const parsed = intentSchema.safeParse(record.value);
    return (
      parsed.success &&
      parsed.data.id === guard.jobId &&
      parsed.data.issue === guard.issue &&
      (parsed.data.generation ?? 0) === (guard.generation ?? 0)
    );
  });
  if (matches.length !== 1) return undefined;
  const owner = matches[0];
  if (!owner) return undefined;
  const controls = tx
    .select()
    .from(records)
    .where(eq(records.namespace, owner.namespace))
    .all()
    .filter((record) => /^control-[0-9]+\.json$/.test(record.name))
    .map((record) => controlSchema.parse(record.value));
  const current = controls.reduce<Control | undefined>(
    (latest, value) => (!latest || value.revision > latest.revision ? value : latest),
    undefined
  );
  if (
    !current ||
    current.cancelled ||
    current.released ||
    current.revision !== guard.controlRevision
  )
    return undefined;
  return { namespace: owner.namespace, control: current };
}

/** Both journals share this SQLite transaction. Cancellation/retry revisions cannot
 * interleave between the handback guard and allowance release. */
export function saveHandback(directory: string, state: ScheduleState, guards: HandbackGuards) {
  return stateConnection(directory, (db, namespace) =>
    db.transaction(
      (tx) => {
        if (
          state.revision > 0 &&
          !tx
            .select()
            .from(records)
            .where(
              and(
                eq(records.namespace, namespace),
                eq(records.name, `schedule-${state.revision - 1}.json`)
              )
            )
            .get()
        )
          return false;
        if (
          tx
            .select()
            .from(records)
            .where(
              and(
                eq(records.namespace, namespace),
                eq(records.name, `schedule-${state.revision}.json`)
              )
            )
            .get()
        )
          return false;
        const completed: HandbackOwner[] = [];
        const intents = tx.select().from(records).where(eq(records.name, 'intent.json')).all();
        for (const guard of guards) {
          const owner = resolveHandbackOwner(tx, intents, guard);
          if (!owner) return false;
          if (completed.some((entry) => entry.namespace === owner.namespace)) return false;
          completed.push(owner);
        }
        for (const entry of completed)
          tx.insert(records)
            .values({
              namespace: entry.namespace,
              name: `control-${entry.control.revision + 1}.json`,
              value: controlSchema.parse({
                ...entry.control,
                revision: entry.control.revision + 1,
                released: true,
              }),
            })
            .run();
        return (
          tx
            .insert(records)
            .values({
              namespace,
              name: `schedule-${state.revision}.json`,
              value: scheduleSchema.parse(state),
            })
            .run().changes === 1
        );
      },
      { behavior: 'immediate' }
    )
  );
}
