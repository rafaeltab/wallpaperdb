import { Effect } from 'effect';
import type { ProjectionChange } from '../../../src/capabilities/projection/index.js';
import { acquireSearchFixture } from '../../search-fixture.js';
import type { GatewayInstanceDsl } from '../gateway-instance-dsl.js';
import type { ProjectionResult } from '../protocols/catalogue-protocol.js';
import type { GatewayStackProtocol } from '../protocols/gateway-protocol.js';
import { GraphqlCatalogueQueries } from './graphql-queries.js';
import type { CatalogueDomainDriver } from './types.js';

export class RealStackCatalogueDriver
  extends GraphqlCatalogueQueries
  implements CatalogueDomainDriver
{
  readonly kind = 'real-stack' as const;

  constructor(
    readonly stack: GatewayStackProtocol,
    gateway?: GatewayInstanceDsl
  ) {
    super((query, variables) => (gateway ?? stack.app).query(query, variables));
  }

  private publish(change: ProjectionChange): Promise<void> {
    const occurrence = { eventId: change.occurrence.id, time: change.occurrence.occurredAt };
    switch (change._tag) {
      case 'WallpaperPublished':
        return this.stack.publishWallpaper({
          wallpaperId: change.wallpaperId,
          profileId: change.profileId,
          assetId: change.assetId,
          sourceId: change.sourceId,
          version: change.version,
          ...occurrence,
        });
      case 'WallpaperDeleted':
        return this.stack.deleteWallpaper({
          wallpaperId: change.wallpaperId,
          assetId: change.assetId,
          ...occurrence,
        });
      case 'AssetCapabilitiesAnnounced':
        return this.stack.publishCapabilities({
          assetId: change.snapshot.assetId,
          revision: change.snapshot.revision,
          terminal: change.snapshot.terminal,
          delivery: {
            nativeCoverage: [...change.snapshot.nativeCoverage],
            limits: change.snapshot.limits.map((limit) => ({ ...limit, fits: [...limit.fits] })),
            capabilities: change.snapshot.capabilities.map((capability) => ({
              ...capability,
              coverage: [...capability.coverage],
            })),
          },
          ...occurrence,
        });
      case 'AssetColorsMeasured':
        return this.stack.publishAssetColors({
          assetId: change.assetId,
          sourceId: change.sourceId,
          revision: change.revision,
          descriptor: change.descriptor,
          ...occurrence,
        });
      case 'ProfilePublished':
        return this.stack.publishLegacyProfileEvent('profile.created', change.profile, {
          eventId: change.occurrence.id,
          timestamp: change.occurrence.occurredAt,
        });
      case 'ProfileDeleted':
        return this.stack.publishLegacyProfileEvent(
          'profile.deleted',
          { id: change.profileId, version: change.version },
          { eventId: change.occurrence.id, timestamp: change.occurrence.occurredAt }
        );
    }
  }

  async record(change: ProjectionChange): Promise<ProjectionResult> {
    await this.publish(change);
    return { _tag: 'Ok', outcome: { _tag: 'Completed' } };
  }

  async sweepTombstones(): Promise<number> {
    const fixture = await acquireSearchFixture(this.stack.search.options);
    try {
      return await Effect.runPromise(fixture.retention.sweep());
    } finally {
      await fixture.dispose();
    }
  }
}
