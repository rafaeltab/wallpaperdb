import type { FastifyInstance } from 'fastify';
import { expect } from 'vitest';
import type {
  ColorQuery,
  Profile,
  ProfileSearchOutcome,
  RenditionFilter,
  SearchProfiles,
  SearchWallpapers,
  Wallpaper,
} from '../../src/capabilities/catalogue/index.js';
import { type WallpaperSummary, wallpaperDetails } from './drivers/graphql-codec.js';
import { GraphqlCatalogueQueries, type WallpaperPage } from './drivers/graphql-queries.js';
import type { CatalogueOutcome, ProfileByHandleLookup } from './protocols/catalogue-protocol.js';

export const defaultGatewayOperatorToken = 'gateway-operator-token-of-more-than-32-characters';

type ProfileSearchPage = Extract<ProfileSearchOutcome, { _tag: 'Found' }>['value'];

export interface PollOptions {
  readonly timeout?: number;
  readonly interval?: number;
}

function resolvePollOptions(
  options: PollOptions = {},
  defaults: { readonly timeout: number; readonly interval: number } = {
    timeout: 10_000,
    interval: 25,
  }
) {
  return {
    timeout: options.timeout ?? defaults.timeout,
    interval: options.interval ?? defaults.interval,
  };
}

function unwrapCatalogueOutcome<A>(outcome: CatalogueOutcome<A>, operation: string): A {
  if (outcome._tag === 'Unavailable') {
    throw new Error(`Gateway ${operation} unavailable: ${String(outcome.cause)}`);
  }
  return outcome.value;
}

function unwrapFound<A>(
  outcome: CatalogueOutcome<{ _tag: 'Found'; value: A } | { _tag: string }>,
  operation: string
): A {
  const found = unwrapCatalogueOutcome(outcome, operation);
  if (!('value' in found)) throw new Error(`Gateway ${operation} returned ${found._tag}`);
  return found.value;
}

export class GatewayInstanceDsl {
  private readonly catalogue = new GraphqlCatalogueQueries((query, variables) =>
    this.query(query, variables)
  );

  constructor(
    readonly app: FastifyInstance,
    private readonly operatorToken = defaultGatewayOperatorToken
  ) {}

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

  async expectReady() {
    const response = await this.ready();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ ready: true });
  }

  async expectNotReady(expectedReason?: string, message?: string) {
    const response = await this.ready();
    expect(response.statusCode, message).toBe(503);
    if (expectedReason !== undefined) {
      expect(response.json().reason, message).toBe(expectedReason);
    }
  }

  async expectHealthy(checks?: Record<string, boolean>) {
    const response = await this.health();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'healthy',
      ...(checks !== undefined ? { checks } : {}),
    });
  }

  async expectEventuallyReady(timeout = 15_000, interval = 25) {
    await expect
      .poll(
        async () => {
          const response = await this.ready();
          return { statusCode: response.statusCode, ready: response.json().ready };
        },
        { timeout, interval }
      )
      .toEqual({ statusCode: 200, ready: true });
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
      await this.catalogue.getWallpaperAs(wallpaperDetails.summary, id),
      'getWallpaper'
    );
  }

  async browseWallpapers(query: SearchWallpapers = {}): Promise<WallpaperPage<WallpaperSummary>> {
    return unwrapFound(
      await this.catalogue.browseWallpapersAs(wallpaperDetails.summary, query),
      'browseWallpapers'
    );
  }

  async browseAllWallpapers(
    query: Omit<SearchWallpapers, 'after' | 'before' | 'last'> = {}
  ): Promise<WallpaperSummary[]> {
    return unwrapCatalogueOutcome(
      await this.catalogue.browseAllWallpapersAs(wallpaperDetails.summary, query),
      'browseAllWallpapers'
    );
  }

  async browseAllDetailedWallpapers(
    query: Omit<SearchWallpapers, 'after' | 'before' | 'last'> = {}
  ): Promise<Wallpaper[]> {
    return unwrapCatalogueOutcome(
      await this.catalogue.browseAllWallpapersAs(wallpaperDetails.listed, query),
      'browseAllDetailedWallpapers'
    );
  }

  async getProfile(id: string): Promise<Profile | null> {
    return unwrapCatalogueOutcome(await this.catalogue.getProfile(id), 'getProfile');
  }

  async getProfileByHandle(handle: string): Promise<ProfileByHandleLookup> {
    return unwrapCatalogueOutcome(
      await this.catalogue.getProfileByHandle(handle),
      'getProfileByHandle'
    );
  }

  async searchProfiles(query: SearchProfiles): Promise<ProfileSearchPage> {
    return unwrapFound(await this.catalogue.searchProfiles(query), 'searchProfiles');
  }

  async getProfilePicture(
    id: string
  ): Promise<{ id: string; hdr: Profile['pictureHdr'] | null } | null> {
    const profile = await this.getProfile(id);
    if (!profile?.pictureAssetId) return null;
    return { id: profile.pictureAssetId, hdr: profile.pictureHdr ?? null };
  }

  async expectVisibleWallpapers(
    expectedIds: readonly string[],
    filter: { profileId?: string; rendition?: RenditionFilter } = {}
  ) {
    expect((await this.browseAllWallpapers(filter)).map(({ wallpaperId }) => wallpaperId)).toEqual(
      expectedIds
    );
  }

  async expectRankedWallpapers(
    expectedIds: readonly string[],
    options: {
      profileId?: string;
      rendition?: RenditionFilter;
      color: ColorQuery;
      first?: number;
    }
  ) {
    expect((await this.browseAllWallpapers(options)).map(({ wallpaperId }) => wallpaperId)).toEqual(
      expectedIds
    );
  }

  async expectProfileVisible(id: string, expected?: Record<string, unknown>, message?: string) {
    const profile = await this.getProfile(id);
    expect(profile, message).not.toBeNull();
    if (expected !== undefined) {
      expect(profile, message).toMatchObject(expected);
    }
  }

  async expectProfileAbsent(id: string) {
    expect(await this.getProfile(id)).toBeNull();
  }

  async expectHandleResolvesTo(handle: string, expected: Record<string, unknown>) {
    expect(await this.getProfileByHandle(handle)).toMatchObject(expected);
  }

  async expectHandleUnknown(handle: string) {
    expect(await this.getProfileByHandle(handle)).toBeNull();
  }

  async expectWallpaperEventuallyVisible(
    id: string,
    expected?: Record<string, unknown>,
    pollOptions: PollOptions = {}
  ) {
    const poll = resolvePollOptions(pollOptions);
    if (expected !== undefined) {
      await expect.poll(() => this.getWallpaper(id), poll).toMatchObject(expected);
    } else {
      await expect.poll(() => this.getWallpaper(id), poll).not.toBeNull();
    }
  }

  async expectWallpaperEventuallyAbsent(id: string, pollOptions: PollOptions = {}) {
    await expect.poll(() => this.getWallpaper(id), resolvePollOptions(pollOptions)).toBeNull();
  }

  async expectEventuallyVisibleWallpapers(
    expectedIds: readonly string[],
    filter: { profileId?: string; rendition?: RenditionFilter } = {},
    pollOptions: PollOptions = {}
  ) {
    await expect
      .poll(
        async () => (await this.browseAllWallpapers(filter)).map(({ wallpaperId }) => wallpaperId),
        resolvePollOptions(pollOptions)
      )
      .toEqual(expectedIds);
  }

  async expectEventuallyRankedWallpapers(
    expectedIds: readonly string[],
    options: {
      profileId?: string;
      rendition?: RenditionFilter;
      color: ColorQuery;
      first?: number;
    },
    pollOptions: PollOptions = {}
  ) {
    await expect
      .poll(
        async () => (await this.browseAllWallpapers(options)).map(({ wallpaperId }) => wallpaperId),
        resolvePollOptions(pollOptions)
      )
      .toEqual(expectedIds);
  }

  async expectProfileEventuallyVisible(
    id: string,
    expected?: Record<string, unknown>,
    pollOptions: PollOptions = {}
  ) {
    const poll = resolvePollOptions(pollOptions);
    if (expected !== undefined) {
      await expect.poll(() => this.getProfile(id), poll).toMatchObject(expected);
    } else {
      await expect.poll(() => this.getProfile(id), poll).not.toBeNull();
    }
  }

  async expectProfileEventuallyAbsent(id: string, pollOptions: PollOptions = {}) {
    await expect.poll(() => this.getProfile(id), resolvePollOptions(pollOptions)).toBeNull();
  }

  async expectHandleEventuallyResolvesTo(
    handle: string,
    expected: Record<string, unknown>,
    pollOptions: PollOptions = {}
  ) {
    await expect
      .poll(() => this.getProfileByHandle(handle), resolvePollOptions(pollOptions))
      .toMatchObject(expected);
  }

  async expectHandleEventuallyUnknown(handle: string, pollOptions: PollOptions = {}) {
    await expect
      .poll(() => this.getProfileByHandle(handle), resolvePollOptions(pollOptions))
      .toBeNull();
  }

  async expectBackfillStatus(expected: Record<string, unknown>) {
    expect((await this.operateBackfills('GET')).json()).toMatchObject(expected);
  }

  async expectBackfillEventuallyCompleted(
    source: string,
    options: PollOptions & { readonly afterStartedAt?: string | undefined } = {}
  ) {
    const poll = resolvePollOptions(options, { timeout: 60_000, interval: 100 });
    const readRun = async () => {
      const states: Array<{ source: string; state?: string; startedAt?: string }> = (
        await this.operateBackfills('GET')
      ).json().backfills;
      return states.find((state) => state.source === source);
    };
    if ('afterStartedAt' in options) {
      expect(options.afterStartedAt).toEqual(expect.any(String));
      await expect
        .poll(async () => {
          const run = await readRun();
          return run?.startedAt !== options.afterStartedAt && run?.state;
        }, poll)
        .toBe('completed');
    } else {
      await expect.poll(readRun, poll).toMatchObject({ state: 'completed' });
    }
  }

  close() {
    return this.app.close();
  }
}
