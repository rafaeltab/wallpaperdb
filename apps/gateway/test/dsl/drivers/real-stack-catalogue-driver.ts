import { Effect } from 'effect';
import type { ProjectionChange } from '../../../src/capabilities/projection/index.js';
import { acquireSearchFixture } from '../../search-fixture.js';
import type { GatewayStackProtocol } from '../protocols/gateway-protocol.js';
import type { ProjectionResult } from '../protocols/projection-protocol.js';
import { GraphqlCatalogueQueries } from './graphql-queries.js';
import type { CatalogueDomainDriver } from './types.js';

/** Writes travel as owner events through NATS; reads cross the running Gateway's GraphQL. */
export class RealStackCatalogueDriver
  extends GraphqlCatalogueQueries
  implements CatalogueDomainDriver
{
  readonly kind = 'real-stack' as const;

  constructor(readonly stack: GatewayStackProtocol) {
    super((query, variables) => stack.app.query(query, variables));
  }

  private async publish(change: ProjectionChange): Promise<string> {
    const occurrence = { eventId: change.occurrence.id, time: change.occurrence.occurredAt };
    switch (change._tag) {
      case 'WallpaperPublished':
        await this.stack.publishWallpaper({
          wallpaperId: change.wallpaperId,
          profileId: change.profileId,
          assetId: change.assetId,
          sourceId: change.sourceId,
          version: change.version,
          ...occurrence,
        });
        return 'WALLPAPER';
      case 'WallpaperDeleted':
        await this.stack.deleteWallpaper({
          wallpaperId: change.wallpaperId,
          assetId: change.assetId,
          ...occurrence,
        });
        return 'WALLPAPER';
      case 'AssetCapabilitiesAnnounced':
        await this.stack.publishCapabilities({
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
        return 'ASSET';
      case 'AssetColorsMeasured':
        await this.stack.publishAssetColors({
          assetId: change.assetId,
          sourceId: change.sourceId,
          revision: change.revision,
          descriptor: change.descriptor,
          ...occurrence,
        });
        return 'WALLPAPER';
      case 'ProfilePublished':
        await this.stack.publishLegacyProfileEvent('profile.created', change.profile, {
          eventId: change.occurrence.id,
          timestamp: change.occurrence.occurredAt,
        });
        return 'PROFILE';
      case 'ProfileDeleted':
        await this.stack.publishLegacyProfileEvent(
          'profile.deleted',
          { id: change.profileId, version: change.version },
          { eventId: change.occurrence.id, timestamp: change.occurrence.occurredAt }
        );
        return 'PROFILE';
    }
  }

  async record(change: ProjectionChange): Promise<ProjectionResult> {
    await this.stack.waitForStreamsDrained([await this.publish(change)]);
    const { wallpaperIndex, profileIndex, assetCapabilitiesIndex, assetColorsIndex } =
      this.stack.search.options;
    const client = this.stack.searchClient();
    try {
      await client.indices.refresh({
        index: [wallpaperIndex, profileIndex, assetCapabilitiesIndex, assetColorsIndex].join(','),
        ignore_unavailable: true,
      });
    } finally {
      await client.close();
    }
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
