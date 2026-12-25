import { and, asc, eq, gt, sql } from 'drizzle-orm';
import type { WorkflowStorePort } from '../../capabilities/creation/index.js';
import { wallpaperIntents } from '../../db/schema.js';
import { decide, type Query } from './database.js';
import { publishedWallpaper } from './messages.js';

export function listings(query: Query): Pick<WorkflowStorePort, 'list' | 'listPublished'> {
  return {
    listPublished: ({ after, limit }) =>
      query('list-published', async (db) => {
        const rows = await db
          .select({ state: wallpaperIntents.state })
          .from(wallpaperIntents)
          .where(
            and(
              sql`${wallpaperIntents.state}->>'state' = 'published'`,
              after === undefined ? undefined : gt(wallpaperIntents.id, after)
            )
          )
          .orderBy(asc(wallpaperIntents.id))
          .limit(limit);
        return decide(() =>
          rows.flatMap(({ state }) =>
            state.state === 'deleted' ? [] : [publishedWallpaper(state)]
          )
        );
      }),
    list: (owner, before) =>
      query('list', async (db) => {
        const rows = await db
          .select({ state: wallpaperIntents.state })
          .from(wallpaperIntents)
          .where(
            and(
              eq(wallpaperIntents.ownerNamespace, owner.namespace),
              eq(wallpaperIntents.contributorId, owner.subject),
              before
                ? sql`(${wallpaperIntents.state}->>'createdAt', ${wallpaperIntents.id}) < (${before.createdAt}, ${before.id})`
                : undefined
            )
          )
          .orderBy(
            sql`${wallpaperIntents.state}->>'createdAt' desc`,
            sql`${wallpaperIntents.id} desc nulls last`
          )
          .limit(100);
        return rows.flatMap(({ state }) => (state.state === 'deleted' ? [] : [state]));
      }),
  };
}
