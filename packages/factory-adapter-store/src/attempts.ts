import { and, eq, inArray, desc } from 'drizzle-orm';
import { Effect } from 'effect';
import { z } from 'zod';
import type { AttemptStore, PlanningAttempt } from '@wallpaperdb/factory-capabilities/plan';
import { Unavailable } from '@wallpaperdb/factory-capabilities/job';
import { stateConnection, planningAttempts as table } from '@wallpaperdb/factory-platform';
import { StoreAdapterError } from './errors.js';
const numbers = z.array(z.number().int().positive().safe());
const issue = z.number().int().positive();
const currentResultSchema = z
  .object({
    kind: z.enum(['preview', 'stale']),
    rejected: z.array(
      z.object({ issue: z.number().int().nonnegative(), reason: z.string() }).strict()
    ),
    input: z
      .object({
        issues: z.array(
          z
            .object({
              number: z.number().int().positive(),
              title: z.string(),
              blockers: numbers,
              parents: numbers,
              // Retired join recovery diagnostics are discarded on decode.
              recovery: z.unknown().optional(),
            })
            .strict()
            .transform(({ recovery: _recovery, ...issue }) => issue)
        ),
      })
      .strict(),
  })
  .strict();
// Retired proposal selections are retained as historical diagnostics, never executable work.
const historicalSelection = z.union([
  z
    .object({ issue, reason: z.string(), includeCodeFromIssues: numbers })
    .strict()
    .transform((item) => ({
      issue: item.issue,
      detail: `${item.reason}. Included code: ${item.includeCodeFromIssues.join(', ') || 'none'}`,
    })),
  z
    .object({ issue, reason: z.string(), dependsOn: numbers, conflicts: numbers })
    .strict()
    .transform((item) => ({
      issue: item.issue,
      detail: `${item.reason}. Dependencies: ${item.dependsOn.join(', ') || 'none'}. Conflicts: ${item.conflicts.join(', ') || 'none'}`,
    })),
]);
const resultSchema = z.union([
  currentResultSchema,
  currentResultSchema
    .extend({ selected: z.array(historicalSelection) })
    .transform(({ selected, ...result }) => ({
      ...result,
      rejected: [
        ...result.rejected,
        ...selected.map(({ issue, detail }) => ({
          issue,
          reason: `Historical advisory selection: ${detail}. No execution authority.`,
        })),
      ],
    })),
]);
const schema = z
  .object({
    id: z.string().uuid(),
    revision: z.number().int().nonnegative(),
    startedAt: z.number().finite(),
    deadline: z.number().finite(),
    phase: z.enum(['discovery', 'handoff', 'freshness', 'succeeded', 'failed']),
    finishedAt: z.number().finite().optional(),
    detail: z.string().max(1000).optional(),
    result: resultSchema.optional(),
  })
  .strict();
export function sqliteAttemptStore(directory: string): AttemptStore {
  const operation = <A>(work: () => A) =>
    Effect.try({
      try: work,
      catch: (cause) => new Unavailable({ operation: 'attempt-store', cause }),
    }).pipe(
      Effect.tapError((error) => Effect.logError(error)),
      Effect.withSpan('factory.attempt-store')
    );
  const translate = (row: typeof table.$inferSelect | undefined) =>
    row
      ? schema.parse({
          id: row.id,
          revision: row.revision,
          startedAt: row.startedAt,
          deadline: row.deadline,
          phase: row.phase,
          finishedAt: row.finishedAt ?? undefined,
          detail: row.detail ?? undefined,
          result: row.result ?? undefined,
        })
      : undefined;
  return {
    latest: () =>
      operation(() =>
        stateConnection(directory, (db) =>
          translate(db.select().from(table).orderBy(desc(table.startedAt)).limit(1).get())
        )
      ),
    pending: () =>
      operation(() =>
        stateConnection(directory, (db) =>
          translate(
            db
              .select()
              .from(table)
              .where(inArray(table.phase, ['discovery', 'handoff', 'freshness']))
              .get()
          )
        )
      ),
    get: (id) =>
      operation(() =>
        stateConnection(directory, (db) =>
          translate(db.select().from(table).where(eq(table.id, id)).get())
        )
      ),
    create: (attempt) =>
      operation(() =>
        stateConnection(directory, (db) => {
          const parsed = schema.parse(attempt);
          if (parsed.revision !== 0 || parsed.phase !== 'discovery')
            throw new StoreAdapterError({ message: 'Invalid initial attempt' });
          return db.insert(table).values(parsed).onConflictDoNothing().run().changes === 1;
        })
      ),
    save: (attempt) =>
      operation(() =>
        stateConnection(directory, (db) => {
          const parsed: PlanningAttempt = schema.parse(attempt);
          return (
            db
              .update(table)
              .set({
                revision: parsed.revision,
                phase: parsed.phase,
                finishedAt: parsed.finishedAt,
                detail: parsed.detail,
                result: parsed.result,
              })
              .where(
                and(
                  eq(table.id, parsed.id),
                  eq(table.revision, parsed.revision - 1),
                  eq(table.startedAt, parsed.startedAt),
                  eq(table.deadline, parsed.deadline)
                )
              )
              .run().changes === 1
          );
        })
      ),
  };
}
