import type {
  Profile,
  SearchProfiles,
  SearchWallpapers,
} from '../../../src/capabilities/catalogue/index.js';
import type { ProjectionChange } from '../../../src/capabilities/projection/index.js';
import type { AssetDeliveryCapabilities } from '../domain/assets.js';
import type { CatalogueOutcome } from '../protocols/catalogue-protocol.js';
import type { GatewayStackProtocol } from '../protocols/gateway-protocol.js';
import type { ProjectionResult } from '../protocols/projection-protocol.js';
import {
  browseWallpapersViaGraphql,
  type GraphqlExecutor,
  queryProfileByHandleViaGraphql,
  queryProfileViaGraphql,
  queryWallpaperViaGraphql,
  searchProfilesViaGraphql,
} from './graphql-codec.js';
import type {
  CatalogueDomainDriver,
  DeleteWallpaperOptions,
  EventOccurrenceOptions,
  MeasureColorsOptions,
  PublishWallpaperOptions,
} from './types.js';

const completedResult: ProjectionResult = { _tag: 'Ok', outcome: { _tag: 'Completed' } };

/**
 * Swappable CatalogueDomainDriver backed by the full real Gateway stack:
 * writes publish real NATS JetStream events and wait for consumer drain + OpenSearch
 * refresh; reads execute real GraphQL HTTP queries against Fastify/Mercurius.
 */
export class RealStackCatalogueDriver implements CatalogueDomainDriver {
  readonly kind = 'real-stack' as const;
  private readonly execute: GraphqlExecutor;
  private eventSequence = 0;

  constructor(readonly stack: GatewayStackProtocol) {
    this.execute = (query, variables) => this.stack.app.query(query, variables);
  }

  private nextEventId(prefix: string): string {
    return `${prefix}_${++this.eventSequence}`;
  }

  private async syncAfterWrite(streams: readonly string[]): Promise<ProjectionResult> {
    await this.stack.waitForStreamsDrained(streams);
    const client = this.stack.searchClient();
    try {
      await client.indices.refresh({
        index: [
          this.stack.search.options.wallpaperIndex,
          this.stack.search.options.profileIndex,
          this.stack.search.options.assetCapabilitiesIndex,
          this.stack.search.options.assetColorsIndex,
        ].join(','),
        ignore_unavailable: true,
      });
    } finally {
      await client.close();
    }
    return completedResult;
  }

  async record(change: ProjectionChange): Promise<ProjectionResult> {
    switch (change._tag) {
      case 'WallpaperPublished':
        return this.publishWallpaper(change.wallpaperId, {
          profileId: change.profileId,
          assetId: change.assetId,
          sourceId: change.sourceId,
          version: change.version,
          eventId: change.occurrence.id,
          occurredAt: change.occurrence.occurredAt,
        });
      case 'WallpaperDeleted':
        return this.deleteWallpaper(change.wallpaperId, {
          assetId: change.assetId,
          eventId: change.occurrence.id,
          occurredAt: change.occurrence.occurredAt,
        });
      case 'AssetCapabilitiesAnnounced':
        return this.announceCapabilities(
          change.snapshot.assetId,
          change.snapshot.revision,
          change.snapshot.terminal
            ? 'terminal'
            : {
                nativeCoverage: change.snapshot.nativeCoverage.map((item) => ({ ...item })),
                limits: change.snapshot.limits.map((limit) => ({
                  ...limit,
                  fits: [...limit.fits],
                })),
                capabilities: change.snapshot.capabilities.map((cap) => ({
                  ...cap,
                  coverage: cap.coverage.map((entry) => ({ ...entry })),
                })),
              },
          { eventId: change.occurrence.id, occurredAt: change.occurrence.occurredAt }
        );
      case 'AssetColorsMeasured':
        return this.measureColors(change.assetId, change.sourceId, {
          revision: change.revision,
          descriptor: change.descriptor,
          eventId: change.occurrence.id,
          occurredAt: change.occurrence.occurredAt,
        });
      case 'ProfilePublished':
        return this.publishProfile(change.profile, {
          eventId: change.occurrence.id,
          occurredAt: change.occurrence.occurredAt,
        });
      case 'ProfileDeleted':
        return this.eraseProfile(change.profileId, change.version, {
          eventId: change.occurrence.id,
          occurredAt: change.occurrence.occurredAt,
        });
    }
  }

  async publishWallpaper(
    wallpaperId: string,
    options: PublishWallpaperOptions = {}
  ): Promise<ProjectionResult> {
    await this.stack.publishWallpaper({
      wallpaperId,
      profileId: options.profileId ?? `owner-${wallpaperId}`,
      assetId: options.assetId ?? `asset-${wallpaperId}`,
      sourceId: options.sourceId ?? `source-${wallpaperId}`,
      version: options.version,
      eventId: options.eventId ?? this.nextEventId(`pub_${wallpaperId}`),
      time: options.occurredAt,
    });
    return this.syncAfterWrite(['WALLPAPER']);
  }

  async deleteWallpaper(
    wallpaperId: string,
    options: DeleteWallpaperOptions = {}
  ): Promise<ProjectionResult> {
    await this.stack.deleteWallpaper({
      wallpaperId,
      assetId: options.assetId ?? `asset-${wallpaperId}`,
      version: options.version ?? 2,
      eventId: options.eventId ?? this.nextEventId(`del_${wallpaperId}`),
      time: options.occurredAt,
    });
    return this.syncAfterWrite(['WALLPAPER']);
  }

  async announceCapabilities(
    assetId: string,
    revision = '1',
    delivery?: AssetDeliveryCapabilities | 'terminal',
    options: EventOccurrenceOptions = {}
  ): Promise<ProjectionResult> {
    await this.stack.publishCapabilities({
      assetId,
      revision,
      terminal: delivery === 'terminal',
      delivery: delivery === 'terminal' ? undefined : delivery,
      eventId: options.eventId ?? this.nextEventId(`cap_${assetId}`),
      time: options.occurredAt,
    });
    return this.syncAfterWrite(['ASSET']);
  }

  async measureColors(
    assetId: string,
    sourceId: string,
    options: MeasureColorsOptions = {}
  ): Promise<ProjectionResult> {
    await this.stack.publishAssetColors({
      assetId,
      sourceId,
      colorName: options.name,
      revision: options.revision,
      eventId: options.eventId ?? this.nextEventId(`col_${assetId}`),
      time: options.occurredAt,
    });
    return this.syncAfterWrite(['ASSET']);
  }

  async publishProfile(
    profile: Profile,
    options: EventOccurrenceOptions = {}
  ): Promise<ProjectionResult> {
    await this.stack.publishLegacyProfileEvent('profile.created', profile, {
      eventId: options.eventId ?? this.nextEventId(`prof_${profile.id}`),
      timestamp: options.occurredAt,
    });
    return this.syncAfterWrite(['PROFILE']);
  }

  async eraseProfile(
    profileId: string,
    version: number,
    options: EventOccurrenceOptions = {}
  ): Promise<ProjectionResult> {
    await this.stack.publishLegacyProfileEvent(
      'profile.deleted',
      { id: profileId, version },
      {
        eventId: options.eventId ?? this.nextEventId(`erase_${profileId}`),
        timestamp: options.occurredAt,
      }
    );
    return this.syncAfterWrite(['PROFILE']);
  }

  async sweepTombstones(): Promise<number> {
    // Full stack sweeps tombstones on startup/hourly schedule; direct sweep is tested on
    // in-process and OpenSearch scoped drivers with TestClock.
    return 0;
  }

  getWallpaper(id: string) {
    return queryWallpaperViaGraphql(this.execute, id);
  }

  browseWallpapers(query?: SearchWallpapers) {
    return browseWallpapersViaGraphql(this.execute, query);
  }

  getProfile(id: string) {
    return queryProfileViaGraphql(this.execute, id);
  }

  getProfileByHandle(handle: string) {
    return queryProfileByHandleViaGraphql(this.execute, handle);
  }

  async getProfiles(ids: string[]): Promise<CatalogueOutcome<Array<Profile | null>>> {
    const results = await Promise.all(ids.map((id) => this.getProfile(id)));
    const profiles: Array<Profile | null> = [];
    for (const result of results) {
      if (result._tag === 'Unavailable') return result;
      profiles.push(result.value);
    }
    return { _tag: 'Ok', value: profiles };
  }

  searchProfiles(query: SearchProfiles) {
    return searchProfilesViaGraphql(this.execute, query);
  }
}
