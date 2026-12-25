import { randomUUID } from 'node:crypto';
import { Effect, Layer, ManagedRuntime } from 'effect';
import type { Pool } from 'pg';
import { announcementPostgresLayer } from '../../src/adapters/announcements/index.js';
import { inspectionPostgresLayer } from '../../src/adapters/inspection/index.js';
import { lifecyclePostgresLayer } from '../../src/adapters/lifecycle/index.js';
import { sourcePostgresLayer } from '../../src/adapters/sources/index.js';
import {
  AnnouncementOutbox,
  type CapabilityAnnouncement,
} from '../../src/capabilities/announcements/index.js';
import {
  Inspection,
  type InspectionOutcome,
  makeInspectionLayer,
  SupplementaryInspector,
} from '../../src/capabilities/inspection/index.js';
import { type CommandContext, LifecycleStore } from '../../src/capabilities/lifecycle/index.js';
import {
  normalizeRenditionRequest,
  processorQualification,
  RenditionProcessor,
  type RenditionLimits,
  SourceStore,
} from '../../src/capabilities/sources/index.js';
import { controlledBytes } from './controlled-bytes.js';
import { sourcesHarness } from './sources-harness.js';

export const announcementContext: CommandContext = {
  occurrence: { source: 'https://test/wallpaper', id: 'change-one' },
  correlationId: 'correlation-one',
  traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
  tracestate: 'vendor=value',
};
const inspected: InspectionOutcome = {
  kind: 'inspected',
  facts: {
    range: 'sdr',
    gamut: 'srgb',
    depth: { kind: 'single', bits: 8 },
    alpha: 'opaque',
  },
};

/** Changes real Assets of one migrated database and reads what they announce. The database must be
 * activated as `configuration`. Reads use the native tools exactly when `support` names a toolchain. */
export async function announcingAssets(
  pool: Pool,
  databaseUrl: string,
  support: {
    readonly renditionLimits?: Partial<RenditionLimits>;
    readonly hdrToolchainDir?: string;
    readonly capabilityCode?: string;
  } = {},
  configuration = 'revision-1'
) {
  const options = {
    databaseUrl,
    ...support,
    maxAttempts: 2,
    retryDelayMs: 1,
    leaseMs: 60000,
  };
  let outcome = inspected;
  const qualification = processorQualification(support.hdrToolchainDir !== undefined);
  const stores = Layer.mergeAll(
    sourcePostgresLayer(options),
    inspectionPostgresLayer(options),
    announcementPostgresLayer(options),
    lifecyclePostgresLayer({ ...options, revision: configuration })
  );
  const runtime = ManagedRuntime.make(
    makeInspectionLayer(support.renditionLimits).pipe(
      Layer.provide(
        Layer.merge(
          Layer.succeed(RenditionProcessor, {
            outputKey: () => 'unused',
            qualification,
            process: () => Effect.die('unused'),
            forAsset: () => Effect.die('unused'),
          }),
          Layer.succeed(SupplementaryInspector, {
            reserve: (work) => work,
            inspect: () => Effect.sync(() => outcome),
          })
        )
      ),
      Layer.provideMerge(stores)
    )
  );
  const sources = sourcesHarness(await runtime.runPromise(SourceStore), controlledBytes(), {
    renditionLimits: support.renditionLimits,
    qualification,
  });
  const outbox = await runtime.runPromise(AnnouncementOutbox);
  return {
    runtime,
    sources,
    outbox,
    create: async () => {
      const id = `asset_${randomUUID()}`;
      await pool.query(
        `INSERT INTO owned_assets (id, application_id, asset_type, owner_namespace, owner_subject)
         VALUES ($1, 'wallpaper', 'wallpaper', 'clerk', 'owner')`,
        [id]
      );
      return id;
    },
    inspect: (next: InspectionOutcome = inspected) => {
      outcome = next;
      return runtime.runPromise(Inspection.use((inspection) => inspection.run(100)));
    },
    delete: (assetId: string, commandId: string = randomUUID()) =>
      runtime.runPromise(
        LifecycleStore.use((store) =>
          store.accept({
            revision: configuration,
            applicationId: 'wallpaper',
            canonical: commandId,
            correlation: { commandId, applicationReference: '' },
            decision: {
              kind: 'delete',
              assetId,
              evidenceRetentionMsByType: { wallpaper: 60000 },
            },
            context: announcementContext,
          })
        )
      ),
    /** What the capabilities read returns now. */
    read: async (assetId: string) => {
      const result = await runtime.runPromise(
        Inspection.use((inspection) => inspection.capabilities(assetId))
      );
      return result.kind === 'capabilities' ? result.snapshot : null;
    },
    /** Whether delivery offers the Asset at a width now. */
    delivers: async (assetId: string, width: number) => {
      const normalized = normalizeRenditionRequest({ w: String(width), format: 'jpg' });
      if (normalized.kind !== 'valid') throw new Error(normalized.reason);
      const outcome = await sources.run((port) =>
        port.deliver(assetId, normalized.request, { bytes: false })
      );
      return outcome.kind;
    },
    /** Every announcement of one Asset in commit order. */
    announced: async (assetId: string): Promise<CapabilityAnnouncement['snapshot'][]> =>
      (
        await pool.query(
          'SELECT snapshot FROM capability_announcements WHERE asset_id = $1 ORDER BY position',
          [assetId]
        )
      ).rows.map((row) => row.snapshot),
    lastContext: async (assetId: string): Promise<CommandContext | null> =>
      (
        await pool.query(
          'SELECT context FROM capability_announcements WHERE asset_id = $1 ORDER BY position DESC LIMIT 1',
          [assetId]
        )
      ).rows[0]?.context,
    pending: async (assetId: string) =>
      (await runtime.runPromise(outbox.pending(1000))).filter(
        (announcement) => announcement.snapshot.assetId === assetId
      ),
    close: async () => {
      await sources.dispose();
      await runtime.dispose();
    },
  };
}
