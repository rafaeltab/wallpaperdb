import { Client } from '@opensearch-project/opensearch';
import { type BackfillEntity, registerBackfillRoute } from '@wallpaperdb/backfill';
import type { AssetCapabilities } from '@wallpaperdb/events';
import { Redacted } from 'effect';
import Fastify from 'fastify';
import { expect } from 'vitest';
import { type CatalogueBackfill, createApp } from '../../../src/app.js';
import type { Config } from '../../../src/config.js';
import { createGatewayTester } from '../../setup.js';
import { type AliasedCatalogueDomainDsl, CatalogueDomainDsl } from '../catalogue-dsl.js';
import type { AliasScope } from '../domain/aliases.js';
import {
  type AssetDeliveryCapabilities,
  emptyDelivery,
  originalOnlyDelivery,
} from '../domain/assets.js';
import { buildVersionedProfile, DEFAULT_TIMESTAMP } from '../domain/catalogue.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildAssetColorsMeasured,
  buildCloudEvent,
  buildProfilePublished,
  buildWallpaperDeleted,
  buildWallpaperPublished,
} from '../domain/events.js';
import { RealStackCatalogueDriver } from '../drivers/real-stack-catalogue-driver.js';
import { defaultGatewayOperatorToken, GatewayInstanceDsl } from '../gateway-instance-dsl.js';
import { defaultBackfillSourceToken } from './backfill-protocol.js';
import { Tally } from './change-signal.js';
import { ConsumerSignals } from './consumer-signals.js';

export interface PublishOptions {
  /** True by default. */
  readonly awaitProjection?: boolean;
}

interface OccurrenceOptions extends PublishOptions {
  readonly eventId?: string;
  readonly time?: string;
}

function selects(filter: string | undefined, subject: string) {
  return filter?.endsWith('.>') ? subject.startsWith(filter.slice(0, -1)) : filter === subject;
}

export class GatewayStackProtocol {
  readonly tester;
  private readonly managedApps: Array<{ close(): Promise<unknown> }> = [];
  private readonly gateways: Array<{ instance: GatewayInstanceDsl; projectionVersion: number }> =
    [];
  private observed: ConsumerSignals | undefined;
  private defaultInstance: GatewayInstanceDsl | undefined;
  private managedSearchClient: Client | undefined;

  constructor(private readonly options: { app?: boolean; configOverrides?: Partial<Config> } = {}) {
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

  /**
   * One test's view of the catalogue, in logical names. It publishes to every running Gateway and
   * reads through one of them.
   */
  scoped({
    gateway,
    aliases,
  }: {
    readonly gateway?: GatewayInstanceDsl;
    readonly aliases?: AliasScope;
  } = {}): AliasedCatalogueDomainDsl {
    return new CatalogueDomainDsl(new RealStackCatalogueDriver(this, gateway)).scoped(aliases);
  }

  async setup() {
    await this.tester.setup();
    this.observed = await ConsumerSignals.observe(await this.nats.getConnection());
    if (this.options.app !== false) {
      const { projectionVersion } = this.getGatewayConfig();
      this.gateways.push({ instance: this.app, projectionVersion });
    }
  }

  private get signals(): ConsumerSignals {
    if (!this.observed) throw new Error('Call setup() before publishing events.');
    return this.observed;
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
      backfillServiceToken: Redacted.make(defaultBackfillSourceToken),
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
    const instance = new GatewayInstanceDsl(app);
    this.managedApps.push(instance);
    this.gateways.push({ instance, projectionVersion: config.projectionVersion });
    return instance;
  }

  async serveProfileBackfillOwner(
    profiles: ReadonlyMap<string, number>,
    beforeAnswer: () => Promise<void> = async () => {}
  ) {
    const owner = Fastify();
    this.managedApps.push(owner);
    const reads = new Tally('owner reads');
    registerBackfillRoute(owner, {
      collection: 'profiles',
      token: defaultBackfillSourceToken,
      read: async ({ after, limit }) => {
        reads.add();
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
    return { owner, collection, reads };
  }

  /** The consumers through which running Gateways receive events with this subject. */
  private async projectingConsumers(subject: string): Promise<string[]> {
    const manager = await (await this.nats.getConnection()).jetstreamManager();
    const versions = this.gateways
      .filter(({ instance }) => !instance.closed)
      .map(({ projectionVersion }) => `-v${projectionVersion}`);
    const names: string[] = [];
    for await (const { name, config } of manager.consumers.list(
      await manager.streams.find(subject)
    )) {
      const running = versions.some((version) => name.endsWith(version));
      if (running && selects(config.filter_subject, subject)) names.push(name);
    }
    if (names.length === 0)
      throw new Error(
        `No running Gateway consumes ${subject}. Start one, or publish with awaitProjection: false.`
      );
    return names;
  }

  async publish(subject: string, event: object, { awaitProjection = true }: PublishOptions = {}) {
    const payload = JSON.stringify(event);
    if (awaitProjection) {
      const consumers = await this.projectingConsumers(subject);
      await this.signals.publishProjected(subject, payload, consumers);
    } else {
      await (await this.nats.getJsClient()).publish(subject, payload);
    }
  }

  async publishCloudEvent(
    service: string,
    type: string,
    id: string,
    data: object,
    { time = DEFAULT_TIMESTAMP, awaitProjection }: OccurrenceOptions = {}
  ) {
    await this.publish(
      type,
      buildCloudEvent({
        source: `https://wallpaperdb/${service}`,
        id,
        type,
        time,
        datacontenttype: 'application/json',
        data,
      }),
      { awaitProjection }
    );
  }

  async publishCapabilities(
    options: OccurrenceOptions & {
      assetId: string;
      revision?: string;
      terminal?: boolean;
      delivery?: AssetDeliveryCapabilities;
    }
  ) {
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
      buildAssetCapabilitiesAnnounced(
        options.assetId,
        revision,
        terminal ? 'terminal' : options.delivery,
        { eventId: options.eventId, occurredAt: options.time }
      ).occurrence.id,
      data,
      options
    );
  }

  async publishWallpaper(
    options: OccurrenceOptions & {
      wallpaperId: string;
      profileId: string;
      assetId?: string;
      sourceId?: string;
      version?: number;
    }
  ) {
    const assetId = options.assetId ?? `asset_${options.wallpaperId}`;
    const sourceId = options.sourceId ?? `src_${options.wallpaperId}`;
    await this.publishCloudEvent(
      'wallpaper',
      'wallpaper.published',
      buildWallpaperPublished(options.wallpaperId, {
        ...options,
        occurredAt: options.time,
      }).occurrence.id,
      {
        wallpaperId: options.wallpaperId,
        contributorId: options.profileId,
        assetId,
        firstSourceId: sourceId,
        initialAnalysisSourceId: sourceId,
        ...(options.version !== undefined ? { version: options.version } : {}),
      },
      options
    );
  }

  async publishDeliverableWallpaper(
    options: OccurrenceOptions & {
      wallpaperId: string;
      profileId: string;
      assetId?: string;
      sourceId?: string;
      revision?: string;
      version?: number;
    }
  ) {
    const assetId = options.assetId ?? `asset_${options.wallpaperId}`;
    await this.publishCapabilities({
      assetId,
      revision: options.revision ?? '1',
      eventId: options.eventId && `evt_cap_${options.eventId}`,
      time: options.time,
      awaitProjection: options.awaitProjection,
    });
    await this.publishWallpaper({ ...options, assetId });
  }

  async deleteWallpaper(
    options: OccurrenceOptions & {
      wallpaperId: string;
      assetId?: string;
      version?: number;
    }
  ) {
    const version = options.version ?? 2;
    const assetId = options.assetId ?? `asset_${options.wallpaperId}`;
    await this.publishCloudEvent(
      'wallpaper',
      'wallpaper.deleted',
      buildWallpaperDeleted(options.wallpaperId, {
        assetId,
        version,
        eventId: options.eventId,
        occurredAt: options.time,
      }).occurrence.id,
      {
        wallpaperId: options.wallpaperId,
        assetId,
        version,
      },
      options
    );
  }

  async publishAssetColors(
    options: OccurrenceOptions & {
      assetId: string;
      sourceId: string;
      colorName?: string;
      descriptor?: import('../../../src/capabilities/catalogue/index.js').ColorDescriptor;
      revision?: number;
    }
  ) {
    const measured = buildAssetColorsMeasured(options.assetId, options.sourceId, {
      name: options.colorName ?? 'red',
      revision: options.revision ?? 1,
      eventId: options.eventId,
      occurredAt: options.time,
    });
    await this.publishCloudEvent(
      'color-extractor',
      'wallpaper.colors.extracted',
      measured.occurrence.id,
      {
        schemaVersion: 2,
        assetId: options.assetId,
        sourceId: options.sourceId,
        revision: measured.revision,
        provenance: measured.provenance,
        measurements: options.descriptor ?? measured.descriptor,
      },
      options
    );
  }

  async publishLegacyProfileEvent(
    eventType: 'profile.created' | 'profile.deleted',
    body: object,
    options: PublishOptions & { eventId?: string; timestamp?: string } = {}
  ) {
    const eventId =
      options.eventId ?? `${eventType}-${JSON.stringify(body).length}-${crypto.randomUUID()}`;
    await this.publish(
      eventType,
      {
        eventId,
        eventType,
        timestamp: options.timestamp ?? DEFAULT_TIMESTAMP,
        profile: body,
      },
      options
    );
  }

  /** Waits until consumers handled every event, including those that owners published. */
  async waitForStreamsDrained(
    streams: readonly string[] = ['WALLPAPER', 'ASSET', 'PROFILE'],
    options: { readonly timeout?: number; readonly projectionVersion?: number } = {}
  ) {
    const manager = await (await this.nats.getConnection()).jetstreamManager();
    const suffix = options.projectionVersion === undefined ? '' : `-v${options.projectionVersion}`;
    await this.signals.waitForBrokerState(
      async () => {
        const infos = await Promise.all(
          streams.map((stream) => manager.consumers.list(stream).next())
        );
        return infos
          .flat()
          .filter(({ name }) => name.endsWith(suffix))
          .every((info) => info.num_pending + info.num_ack_pending === 0);
      },
      () => `consumers of ${streams.join(', ')} to handle every event`,
      options.timeout ?? 20_000
    );
  }

  /** Waits for events that owners publish on their own. Publishing through the stack waits itself. */
  async waitForAcknowledgements(stream: string, consumer: string, count: number, timeout?: number) {
    await this.signals.waitForCount('Acknowledged', stream, consumer, count, timeout);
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

  async expectColorRecordCount(
    assetIds: readonly string[],
    expectedCount: number,
    index = this.tester.search.options.assetColorsIndex,
    message?: string
  ) {
    expect(await this.countAssetColorRecords(assetIds, index), message).toBe(expectedCount);
  }

  async expectDocumentEventuallyAbsent(index: string, id: string, timeout = 10_000) {
    await expect.poll(() => this.documentExists(index, id), { timeout }).toBe(false);
  }

  async createAndCloseIndex(index: string): Promise<void> {
    const client = this.getManagedSearchClient();
    await client.indices.create({ index });
    await client.indices.close({ index });
  }
}
