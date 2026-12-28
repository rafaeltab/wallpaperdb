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
} from './drivers/graphql-codec.js';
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

  async expectVisibleWallpapers(
    expectedIds: readonly string[],
    filter: { profileId?: string; rendition?: RenditionFilter } = {}
  ) {
    expect((await this.visibleWallpapers(filter)).map(({ wallpaperId }) => wallpaperId)).toEqual(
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
    expect(
      (await this.rankWallpapersByColor(options)).map(({ wallpaperId }) => wallpaperId)
    ).toEqual(expectedIds);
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
        async () => (await this.visibleWallpapers(filter)).map(({ wallpaperId }) => wallpaperId),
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
        async () =>
          (await this.rankWallpapersByColor(options)).map(({ wallpaperId }) => wallpaperId),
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
