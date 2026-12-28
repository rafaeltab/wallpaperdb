import { Client } from '@opensearch-project/opensearch';
import { type BackfillEntity, registerBackfillRoute } from '@wallpaperdb/backfill';
import type { AssetCapabilities } from '@wallpaperdb/events';
import { Redacted } from 'effect';
import Fastify, { type FastifyInstance } from 'fastify';
import { expect } from 'vitest';
import { type CatalogueBackfill, createApp } from '../../../src/app.js';
import type {
  ColorQuery,
  Profile,
  ProfileSearchOutcome,
  RenditionFilter,
  SearchProfiles,
  SearchWallpapers,
  Wallpaper,
} from '../../../src/capabilities/catalogue/index.js';
import type { Config } from '../../../src/config.js';
import { createGatewayTester } from '../../setup.js';
import {
  type AssetDeliveryCapabilities,
  emptyDelivery,
  originalOnlyDelivery,
} from '../domain/assets.js';
import { buildVersionedProfile, DEFAULT_TIMESTAMP } from '../domain/catalogue.js';
import {
  buildAssetColorsMeasured,
  buildCloudEvent,
  buildProfilePublished,
} from '../domain/events.js';
import {
  browseAllWallpapersViaGraphql,
  browseAllWallpaperSummariesViaGraphql,
  browseWallpaperSummariesViaGraphql,
  type GraphqlExecutor,
  queryProfileByHandleViaGraphql,
  queryProfileViaGraphql,
  queryWallpaperSummaryViaGraphql,
  searchProfilesViaGraphql,
  type WallpaperSummary,
  type WallpaperSummaryPage,
} from '../drivers/graphql-codec.js';
import type { CatalogueOutcome, ProfileByHandleLookup } from './catalogue-protocol.js';

export const defaultGatewayBackfillToken = 'gateway-backfill-token-of-more-than-32-characters';
export const defaultGatewayOperatorToken = 'gateway-operator-token-of-more-than-32-characters';

type ProfileSearchPage = Extract<ProfileSearchOutcome, { _tag: 'Found' }>['value'];

function unwrapCatalogueOutcome<A>(outcome: CatalogueOutcome<A>, operation: string): A {
  if (outcome._tag === 'Unavailable') {
    throw new Error(`Gateway ${operation} unavailable: ${String(outcome.cause)}`);
  }
  return outcome.value;
}

export class GatewayInstanceDsl {
  private readonly executeGraphql: GraphqlExecutor;

  constructor(
    readonly app: FastifyInstance,
    private readonly operatorToken = defaultGatewayOperatorToken
  ) {
    this.executeGraphql = (query, variables) => this.query(query, variables);
  }

  async query(document: string, variables?: Record<string, unknown>) {
    const response = await this.app.inject({
      method: 'POST',
      url: '/graphql',
      payload: variables ? { query: document, variables } : { query: document },
    });
    return {
      status: response.statusCode,
      // biome-ignore lint/suspicious/noExplicitAny: GraphQL response payloads vary by query shape
      body: response.json() as any,
    };
  }

  ready() {
    return this.app.inject({ url: '/ready' });
  }

  health() {
    return this.app.inject({ url: '/health' });
  }

  async expectEventuallyReady(timeout = 15_000, interval = 25) {
    await expect.poll(async () => (await this.ready()).statusCode, { timeout, interval }).toBe(200);
  }

  operateBackfills(method: 'GET' | 'POST', path = '') {
    return this.app.inject({
      method,
      url: `/internal/backfills${path}`,
      headers: { authorization: `Bearer ${this.operatorToken}` },
    });
  }

  async getWallpaper(id: string): Promise<WallpaperSummary | null> {
    return unwrapCatalogueOutcome(
      await queryWallpaperSummaryViaGraphql(this.executeGraphql, id),
      'getWallpaper'
    );
  }

  async browseWallpapers(query: SearchWallpapers = {}): Promise<WallpaperSummaryPage> {
    return unwrapCatalogueOutcome(
      await browseWallpaperSummariesViaGraphql(this.executeGraphql, query),
      'browseWallpapers'
    );
  }

  async browseAllWallpapers(
    query: Omit<SearchWallpapers, 'after' | 'before' | 'last'> = {}
  ): Promise<WallpaperSummary[]> {
    return unwrapCatalogueOutcome(
      await browseAllWallpaperSummariesViaGraphql(this.executeGraphql, query),
      'browseAllWallpapers'
    );
  }

  async browseAllDetailedWallpapers(
    query: Omit<SearchWallpapers, 'after' | 'before' | 'last'> = {}
  ): Promise<Wallpaper[]> {
    return unwrapCatalogueOutcome(
      await browseAllWallpapersViaGraphql(this.executeGraphql, query),
      'browseAllDetailedWallpapers'
    );
  }

  async rankWallpapersByColor(options: {
    profileId?: string;
    rendition?: RenditionFilter;
    color: ColorQuery;
    first?: number;
  }): Promise<WallpaperSummary[]> {
    return this.browseAllWallpapers(options);
  }

  async getProfile(id: string): Promise<Profile | null> {
    return unwrapCatalogueOutcome(
      await queryProfileViaGraphql(this.executeGraphql, id),
      'getProfile'
    );
  }

  async getProfileByHandle(handle: string): Promise<ProfileByHandleLookup> {
    return unwrapCatalogueOutcome(
      await queryProfileByHandleViaGraphql(this.executeGraphql, handle),
      'getProfileByHandle'
    );
  }

  async searchProfiles(query: SearchProfiles): Promise<ProfileSearchPage> {
    const outcome = unwrapCatalogueOutcome(
      await searchProfilesViaGraphql(this.executeGraphql, query),
      'searchProfiles'
    );
    if (outcome._tag !== 'Found') {
      throw new Error(`Gateway searchProfiles returned ${outcome._tag}`);
    }
    return outcome.value;
  }

  async getProfilePicture(
    id: string
  ): Promise<{ id: string; hdr: Profile['pictureHdr'] | null } | null> {
    const profile = await this.getProfile(id);
    if (!profile?.pictureAssetId) return null;
    return { id: profile.pictureAssetId, hdr: profile.pictureHdr ?? null };
  }

  async hasProfile(id: string): Promise<boolean> {
    return (await this.getProfile(id)) !== null;
  }

  async visibleWallpapers(
    filter: { profileId?: string; rendition?: RenditionFilter } = {}
  ): Promise<WallpaperSummary[]> {
    return this.browseAllWallpapers(filter);
  }

  close() {
    return this.app.close();
  }
}

export class GatewayStackProtocol {
  readonly tester;
  private readonly managedApps: FastifyInstance[] = [];
  private defaultInstance: GatewayInstanceDsl | undefined;
  private managedSearchClient: Client | undefined;

  constructor(options: { app?: boolean; configOverrides?: Partial<Config> } = {}) {
    this.tester = createGatewayTester(options);
  }

  get app(): GatewayInstanceDsl {
    if (!this.defaultInstance) {
      this.defaultInstance = new GatewayInstanceDsl(this.tester.getApp());
    }
    return this.defaultInstance;
  }

  get search() {
    return this.tester.search;
  }

  get nats() {
    return this.tester.nats;
  }

  getGatewayConfig() {
    return this.tester.getGatewayConfig();
  }

  getEnvironment() {
    return this.tester.getEnvironment();
  }

  setup() {
    return this.tester.setup();
  }

  async closeManagedApps() {
    await Promise.all(this.managedApps.splice(0).map((app) => app.close()));
  }

  async destroy() {
    await this.closeManagedApps();
    await this.managedSearchClient?.close();
    this.managedSearchClient = undefined;
    await this.tester.destroy();
  }

  versionConfig(projectionVersion: number, name: string, overrides: Partial<Config> = {}): Config {
    return {
      ...this.tester.getGatewayConfig(),
      projectionVersion,
      opensearchIndex: this.tester.search.index(`wallpapers_${name}`),
      opensearchProfileIndex: this.tester.search.index(`profiles_${name}`),
      opensearchAssetColorsIndex: this.tester.search.index(`asset-colors_${name}`),
      opensearchAssetCapabilitiesIndex: this.tester.search.index(`asset-capabilities_${name}`),
      backfillServiceToken: Redacted.make(defaultGatewayBackfillToken),
      operatorToken: Redacted.make(defaultGatewayOperatorToken),
      ...overrides,
    };
  }

  async startGateway(
    config: Config = this.tester.getGatewayConfig(),
    options: { backfills?: readonly CatalogueBackfill[] } = {}
  ): Promise<GatewayInstanceDsl> {
    const app = await createApp(config, {
      logger: false,
      enableOtel: false,
      ...(options.backfills !== undefined ? { backfills: options.backfills } : {}),
    });
    this.managedApps.push(app);
    return new GatewayInstanceDsl(app);
  }

  async serveProfileBackfillOwner(
    profiles: ReadonlyMap<string, number>,
    beforeAnswer: () => Promise<void> = async () => {}
  ) {
    const owner = Fastify();
    this.managedApps.push(owner);
    let reads = 0;
    registerBackfillRoute(owner, {
      collection: 'profiles',
      token: defaultGatewayBackfillToken,
      read: async ({ after, limit }) => {
        reads++;
        const entities: BackfillEntity[] = [...profiles]
          .filter(([id]) => after === undefined || id > after)
          .slice(0, limit)
          .map(([id, revision]) => ({ id, revision, snapshot: {} }));
        await beforeAnswer();
        const next = entities.length === limit ? entities.at(-1)?.id : undefined;
        return { entities, ...(next === undefined ? {} : { nextCursor: next }) };
      },
    });
    const origin = await owner.listen({ port: 0, host: '127.0.0.1' });
    const collection: CatalogueBackfill = {
      index: 'profiles',
      collection: 'profiles',
      origin,
      toChange: ({ id, revision }) =>
        buildProfilePublished(buildVersionedProfile(id, Number(revision))),
    };
    return { owner, collection, reads: () => reads };
  }

  async publishCloudEvent(
    service: string,
    type: string,
    id: string,
    data: object,
    time = '2026-09-15T12:00:00.000Z'
  ) {
    const js = await this.tester.nats.getJsClient();
    await js.publish(
      type,
      JSON.stringify(
        buildCloudEvent({
          source: `https://wallpaperdb/${service}`,
          id,
          type,
          time,
          datacontenttype: 'application/json',
          data,
        })
      )
    );
  }

  async publishCapabilities(options: {
    assetId: string;
    revision?: string;
    terminal?: boolean;
    delivery?: AssetDeliveryCapabilities;
    eventId?: string;
    time?: string;
  }) {
    const revision = options.revision ?? '1';
    const terminal = options.terminal ?? false;
    const data: AssetCapabilities = {
      assetId: options.assetId,
      revision,
      terminal,
      ...(terminal ? emptyDelivery : (options.delivery ?? originalOnlyDelivery)),
    };
    await this.publishCloudEvent(
      'asset',
      'asset.capabilities',
      options.eventId ?? `announced-${options.assetId}-${revision}`,
      data,
      options.time
    );
  }

  async publishWallpaper(options: {
    wallpaperId: string;
    profileId: string;
    assetId?: string;
    sourceId?: string;
    version?: number;
    eventId?: string;
    time?: string;
  }) {
    const assetId = options.assetId ?? `asset_${options.wallpaperId}`;
    const sourceId = options.sourceId ?? `src_${options.wallpaperId}`;
    await this.publishCloudEvent(
      'wallpaper',
      'wallpaper.published',
      options.eventId ?? `evt_publish_${options.wallpaperId}`,
      {
        wallpaperId: options.wallpaperId,
        contributorId: options.profileId,
        assetId,
        firstSourceId: sourceId,
        initialAnalysisSourceId: sourceId,
        ...(options.version !== undefined ? { version: options.version } : {}),
      },
      options.time
    );
  }

  async publishDeliverableWallpaper(options: {
    wallpaperId: string;
    profileId: string;
    assetId?: string;
    sourceId?: string;
    revision?: string;
    version?: number;
    eventId?: string;
    time?: string;
  }) {
    const assetId = options.assetId ?? `asset_${options.wallpaperId}`;
    const eventId = options.eventId ?? `evt_publish_${options.wallpaperId}`;
    await this.publishCapabilities({
      assetId,
      revision: options.revision ?? '1',
      eventId: `evt_cap_${eventId}`,
      time: options.time,
    });
    await this.publishWallpaper({ ...options, assetId, eventId });
  }

  async deleteWallpaper(options: {
    wallpaperId: string;
    assetId?: string;
    version?: number;
    eventId?: string;
    time?: string;
  }) {
    await this.publishCloudEvent(
      'wallpaper',
      'wallpaper.deleted',
      options.eventId ?? `evt_deleted_${options.wallpaperId}`,
      {
        wallpaperId: options.wallpaperId,
        assetId: options.assetId ?? `asset_${options.wallpaperId}`,
        version: options.version ?? 2,
      },
      options.time
    );
  }

  async publishAssetColors(options: {
    assetId: string;
    sourceId: string;
    colorName?: string;
    descriptor?: import('../../../src/capabilities/catalogue/index.js').ColorDescriptor;
    revision?: number;
    eventId?: string;
    time?: string;
  }) {
    const measured = buildAssetColorsMeasured(options.assetId, options.sourceId, {
      name: options.colorName ?? 'red',
      revision: options.revision ?? 1,
    });
    await this.publishCloudEvent(
      'color-extractor',
      'wallpaper.colors.extracted',
      options.eventId ?? `measured-${options.assetId}`,
      {
        schemaVersion: 2,
        assetId: options.assetId,
        sourceId: options.sourceId,
        revision: measured.revision,
        provenance: measured.provenance,
        measurements: options.descriptor ?? measured.descriptor,
      },
      options.time
    );
  }

  async publishLegacyProfileEvent(
    eventType: 'profile.created' | 'profile.deleted',
    body: object,
    options: { eventId?: string; timestamp?: string } = {}
  ) {
    const js = await this.tester.nats.getJsClient();
    const eventId =
      options.eventId ?? `${eventType}-${JSON.stringify(body).length}-${crypto.randomUUID()}`;
    await js.publish(
      eventType,
      JSON.stringify({
        eventId,
        eventType,
        timestamp: options.timestamp ?? DEFAULT_TIMESTAMP,
        profile: body,
      })
    );
  }

  async waitForStreamsDrained(
    streams: readonly string[] = ['WALLPAPER', 'ASSET', 'PROFILE'],
    timeout = 20_000
  ) {
    const manager = await (await this.tester.nats.getConnection()).jetstreamManager();
    await expect
      .poll(
        async () => {
          const infos = await Promise.all(
            streams.map((stream) => manager.consumers.list(stream).next())
          );
          return infos
            .flat()
            .reduce((sum, info) => sum + info.num_pending + info.num_ack_pending, 0);
        },
        { timeout, interval: 50 }
      )
      .toBe(0);
  }

  private getManagedSearchClient(): Client {
    if (!this.managedSearchClient) {
      this.managedSearchClient = new Client({ node: this.tester.search.options.url });
    }
    return this.managedSearchClient;
  }

  searchClient() {
    return new Client({ node: this.tester.search.options.url });
  }

  async countAssetColorRecords(
    assetIds: readonly string[],
    index = this.tester.search.options.assetColorsIndex
  ): Promise<number> {
    if (assetIds.length === 0) return 0;
    const client = this.getManagedSearchClient();
    await client.indices.refresh({ index });
    const { body } = await client.count({
      index,
      body: { query: { terms: { assetId: [...assetIds] } } },
    });
    return body.count;
  }

  async findColoredAssetIds(
    assetIds: readonly string[],
    index = this.tester.search.options.assetColorsIndex
  ): Promise<string[]> {
    if (assetIds.length === 0) return [];
    const client = this.getManagedSearchClient();
    await client.indices.refresh({ index });
    const { body } = await client.search({
      index,
      body: { size: assetIds.length, query: { terms: { assetId: [...assetIds] } } },
    });
    return body.hits.hits.flatMap((hit: { _source?: { assetId?: string } }) =>
      hit._source?.assetId ? [hit._source.assetId] : []
    );
  }

  async readWallpaperSource(
    id: string,
    index = this.tester.search.options.wallpaperIndex
  ): Promise<Record<string, unknown> | undefined> {
    const { body } = await this.getManagedSearchClient().mget({ index, body: { ids: [id] } });
    return (body.docs[0] as { _source?: Record<string, unknown> } | undefined)?._source;
  }

  async indexDocument(index: string, id: string, body: Record<string, unknown>): Promise<void> {
    await this.getManagedSearchClient().index({ index, id, body, refresh: true });
  }

  async documentExists(index: string, id: string): Promise<boolean> {
    const { body } = await this.getManagedSearchClient().exists({ index, id });
    return Boolean(body);
  }

  async getIndexMapping(index: string | readonly string[]) {
    const target = typeof index === 'string' ? index : index.join(',');
    const { body } = await this.getManagedSearchClient().indices.getMapping({ index: target });
    return body as Record<string, { mappings: Record<string, unknown> }>;
  }

  async getIndexSettings(index: string) {
    const { body } = await this.getManagedSearchClient().indices.getSettings({ index });
    return body as Record<string, { settings: Record<string, unknown> }>;
  }

  async indexExists(index: string): Promise<boolean> {
    const { body } = await this.getManagedSearchClient().indices.exists({ index });
    return Boolean(body);
  }

  async createAndCloseIndex(index: string): Promise<void> {
    const client = this.getManagedSearchClient();
    await client.indices.create({ index });
    await client.indices.close({ index });
  }
}
