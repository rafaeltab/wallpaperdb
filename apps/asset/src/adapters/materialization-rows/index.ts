import { and, inArray, ne, sql } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/node-postgres';
import { blockingRunStates } from '../../capabilities/bulk-generation/index.js';
import type { CommandContext } from '../../capabilities/lifecycle/index.js';
import type { SourceState } from '../../capabilities/sources/index.js';
import { bulkGenerationRuns, deliveryAnnouncements, materializationJobs } from '../../db/schema.js';

type Transaction = Parameters<Parameters<ReturnType<typeof drizzle>['transaction']>[0]>[0];

/** Schedules the Asset's target reconciliation. A run already in progress keeps its lease and
 * finds the newer generation when it finishes; other work starts again with fresh attempts. */
export async function scheduleMaterialization(
  tx: Transaction,
  assetId: string,
  applicationId: string,
  context: CommandContext | undefined
) {
  const running = sql`${materializationJobs.status} = 'running'`;
  await tx
    .insert(materializationJobs)
    .values({ assetId, applicationId, context })
    .onConflictDoUpdate({
      target: materializationJobs.assetId,
      set: {
        generation: sql`${materializationJobs.generation} + 1`,
        context: sql`excluded.context`,
        status: sql`CASE WHEN ${running} THEN 'running' ELSE 'pending' END`,
        // A running holder settles a changed generation as fresh; a crashed one gets a full budget.
        attempts: 0,
        availableAt: sql`CASE WHEN ${running} THEN ${materializationJobs.availableAt} ELSE now() END`,
        notifiedAt: null,
        notificationId: sql`gen_random_uuid()::text`,
      },
    });
}

/** Acceptance, withdrawal and a new Default each change what the Asset's targets select.
 * `prior` is read before the change, which may update the state in place. */
export async function scheduleOnSelectionChange(
  tx: Transaction,
  prior: { readonly sources: readonly string[]; readonly defaultSourceId: string | null },
  next: SourceState,
  context: CommandContext | undefined
) {
  const members = new Set(prior.sources);
  const sameMembers =
    members.size === next.sources.length &&
    next.sources.every((source) => members.has(source.sourceId));
  if (sameMembers && next.defaultSourceId === prior.defaultSourceId) return;
  await scheduleMaterialization(tx, next.asset.id, next.asset.applicationId, context);
}

/** Restarts the announcement of every live Asset: support an activation withdrew is already
 * ineligible, and advancing delivery revisions makes the changed capabilities observable. */
export async function announceSupport(tx: Transaction, supportRevision: string) {
  const restart = { supportRevision, after: '', status: 'pending' };
  await tx
    .insert(deliveryAnnouncements)
    .values({ id: 1, ...restart })
    .onConflictDoUpdate({ target: deliveryAnnouncements.id, set: restart });
}

/** A run bound to another materialization revision never dispatches again, even if that
 * revision is activated again later: its targets need an explicit new plan and start. */
export async function replanRuns(tx: Transaction, revision: string) {
  await tx
    .update(bulkGenerationRuns)
    .set({ state: 'needs-replan' })
    .where(
      and(
        inArray(bulkGenerationRuns.state, [...blockingRunStates]),
        ne(bulkGenerationRuns.revision, revision)
      )
    );
}
