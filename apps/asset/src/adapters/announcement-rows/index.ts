import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/node-postgres';
import { Effect } from 'effect';
import {
  type CapabilitySnapshot,
  describeCapabilities,
} from '../../capabilities/inspection/index.js';
import type { CommandContext } from '../../capabilities/lifecycle/index.js';
import {
  canonicalJson,
  type RenditionLimits,
  resolveRenditionLimits,
} from '../../capabilities/sources/index.js';
import {
  assetDeletions,
  assetSourceState,
  capabilityAnnouncements,
  capabilitySupport,
  ownedAssets,
} from '../../db/schema.js';
import { inspectedAsset, type OwnerlessState } from '../inspection-rows/index.js';
import { openHdrToolchain } from '../native/index.js';

type Transaction = Parameters<Parameters<ReturnType<typeof drizzle>['transaction']>[0]>[0];

const digest = (content: string) => createHash('sha256').update(content).digest('hex');

/** The rendition processing whose capabilities a store announces. It must equal the support the
 * same process delivers with. */
export interface AnnouncedSupport {
  readonly renditionLimits?: Partial<RenditionLimits>;
  readonly hdrToolchainDir?: string;
  /** Identifies the build's code that decides capabilities. */
  readonly capabilityCode?: string;
}
export interface DescribedSupport {
  /** Processes with equal revisions describe every Asset alike. */
  readonly revision: string;
  readonly describe: ReturnType<typeof describeCapabilities>;
}

export const describeSupport = ({
  renditionLimits,
  hdrToolchainDir,
  capabilityCode,
}: AnnouncedSupport) =>
  Effect.promise(() => openHdrToolchain(hdrToolchainDir)).pipe(
    Effect.map((tools): DescribedSupport => {
      // The deadline of processing decides no capability.
      const { timeoutMs: _, ...limits } = resolveRenditionLimits(renditionLimits);
      const hdrTools = tools !== undefined;
      return {
        describe: describeCapabilities({ limits: renditionLimits, hdrTools }),
        revision: digest(
          canonicalJson({ limits, hdrTools, capabilityCode: capabilityCode ?? null })
        ),
      };
    })
  );

/** Equal for snapshots that differ only in their revision. */
export const contentDigest = (snapshot: CapabilitySnapshot) =>
  digest(canonicalJson({ ...snapshot, revision: null }));

/** The support announcements describe now, unchanged until the transaction ends. Undefined before
 * any service process started. Lock Assets first. */
export async function announcedSupport(tx: Transaction) {
  const [active] = await tx
    .select({ revision: capabilitySupport.revision })
    .from(capabilitySupport)
    .where(eq(capabilitySupport.id, 1))
    .for('share');
  return active?.revision;
}

/** Announces what the Asset can deliver at its new delivery revision. Call it after every other
 * write of the change, while the transaction holds the Asset's lock. A process whose support is
 * not the announced one leaves the announcement to reannouncement. */
export async function announceCapabilities(
  tx: Transaction,
  state: OwnerlessState,
  support: DescribedSupport,
  context: CommandContext | undefined
) {
  const assetId = state.asset.id;
  const record = (announced: { announcedSupport: string; announcedContent: string | null }) =>
    tx.update(assetSourceState).set(announced).where(eq(assetSourceState.assetId, assetId));
  const active = await announcedSupport(tx);
  if (active !== undefined && active !== support.revision) {
    await record({ announcedSupport: '', announcedContent: null });
    return;
  }
  const snapshot = support.describe(await inspectedAsset(tx, assetId, state));
  await tx.insert(capabilityAnnouncements).values({
    assetId,
    applicationId: state.asset.applicationId,
    revision: snapshot.revision,
    snapshot,
    context,
  });
  await record({ announcedSupport: support.revision, announcedContent: contentDigest(snapshot) });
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
