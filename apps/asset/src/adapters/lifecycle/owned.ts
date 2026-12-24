import { and, asc, eq, gt, isNull } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/node-postgres';
import type { OwnedAsset, OwnedAssetRecord, Owner } from '../../capabilities/lifecycle/index.js';
import { ownedAssets } from '../../db/schema.js';

type Database = ReturnType<typeof drizzle>;

export async function findOwnedAsset(db: Database, id: string): Promise<OwnedAsset | null> {
  const [row] = await db
    .select()
    .from(ownedAssets)
    .where(and(eq(ownedAssets.id, id), isNull(ownedAssets.deletedAt)));
  return row && row.ownerSubject !== null
    ? {
        id: row.id,
        applicationId: row.applicationId,
        assetType: row.assetType,
        owner: { namespace: row.ownerNamespace, subject: row.ownerSubject },
      }
    : null;
}

export async function listOwnedAssets(
  db: Database,
  owner: Owner,
  after: number,
  limit: number
): Promise<readonly OwnedAssetRecord[]> {
  const rows = await db
    .select()
    .from(ownedAssets)
    .where(
      and(
        eq(ownedAssets.ownerNamespace, owner.namespace),
        eq(ownedAssets.ownerSubject, owner.subject),
        gt(ownedAssets.position, after),
        isNull(ownedAssets.deletedAt)
      )
    )
    .orderBy(asc(ownedAssets.position))
    .limit(limit);
  return rows.map((row) => ({
    id: row.id,
    applicationId: row.applicationId,
    assetType: row.assetType,
    createdAt: row.createdAt.toISOString(),
    position: row.position,
  }));
}
