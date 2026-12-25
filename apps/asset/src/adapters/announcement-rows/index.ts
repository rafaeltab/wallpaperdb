import { sql } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/node-postgres';
import { Effect } from 'effect';
import { describeCapabilities } from '../../capabilities/inspection/index.js';
import type { CommandContext } from '../../capabilities/lifecycle/index.js';
import type { RenditionLimits, SourceState } from '../../capabilities/sources/index.js';
import { assetDeletions, capabilityAnnouncements, ownedAssets } from '../../db/schema.js';
import { inspectedAsset } from '../inspection-rows/index.js';
import { openHdrToolchain } from '../native/index.js';

type Transaction = Parameters<Parameters<ReturnType<typeof drizzle>['transaction']>[0]>[0];

/** The rendition processing whose capabilities a store announces. It must equal the support the
 * same process delivers with. */
export interface AnnouncedSupport {
  readonly renditionLimits?: Partial<RenditionLimits>;
  readonly hdrToolchainDir?: string;
}
export const describeSupport = ({ renditionLimits, hdrToolchainDir }: AnnouncedSupport) =>
  Effect.promise(() => openHdrToolchain(hdrToolchainDir)).pipe(
    Effect.map((tools) =>
      describeCapabilities({ limits: renditionLimits, hdrTools: tools !== undefined })
    )
  );

/** Announces what the Asset can deliver at its new delivery revision. Call it after every other
 * write of the change, while the transaction holds the Asset's lock. */
export async function announceCapabilities(
  tx: Transaction,
  state: SourceState,
  describe: ReturnType<typeof describeCapabilities>,
  context: CommandContext | undefined
) {
  const snapshot = describe(await inspectedAsset(tx, state.asset.id, state));
  await tx.insert(capabilityAnnouncements).values({
    assetId: snapshot.assetId,
    applicationId: state.asset.applicationId,
    revision: snapshot.revision,
    snapshot,
    context,
  });
}

/** Announces the end of each Asset at the final revision its deletion recorded. */
export async function announceDeletions(
  tx: Transaction,
  assetIds: readonly string[],
  context: CommandContext | undefined
) {
  await tx.execute(sql`
    INSERT INTO ${capabilityAnnouncements} (asset_id, application_id, revision, snapshot, context)
    SELECT asset.id, asset.application_id, deletion.delivery_revision,
      jsonb_build_object('assetId', asset.id, 'revision', deletion.delivery_revision,
        'terminal', true, 'nativeCoverage', '[]'::jsonb, 'limits', '[]'::jsonb,
        'capabilities', '[]'::jsonb),
      ${context ? JSON.stringify(context) : null}::jsonb
    FROM ${assetDeletions} deletion JOIN ${ownedAssets} asset ON asset.id = deletion.asset_id
    WHERE asset.id = ANY(${sql.param(assetIds)}::text[])`);
}
