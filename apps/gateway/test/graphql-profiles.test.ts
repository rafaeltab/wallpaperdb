import { afterEach, describe, expect, it } from 'vitest';
import { CatalogueUnavailable } from '../src/capabilities/catalogue/index.js';
import { DEFAULT_TIMESTAMP } from './dsl/domain/catalogue.js';
import { gatewayDsl } from './dsl/index.js';
import {
  sampleGraphqlPage,
  sampleGraphqlProfile,
  sampleGraphqlWallpaper,
} from './dsl/protocols/graphql-protocol.js';
import { drivingAdapterUnitTests } from './tags.js';

const { graphql } = gatewayDsl;

afterEach(graphql.closeAll);

describe('GraphQL profile driving contract', drivingAdapterUnitTests, () => {
  it('returns Profiles by ID and Handle, public picture and canonical path', async () => {
    const gateway = await graphql.controlled();
    const byId = await gateway.getProfile('profile_a', { fields: 'full' });
    const byHandle = await gateway.getProfileByHandle('ARTIST', { fields: 'summary' });

    expect(byId.body.data.profile).toEqual({
      id: 'profile_a',
      handle: 'artist',
      displayName: 'Artist',
      biographyMarkdown: 'A biography',
      version: 1,
      createdAt: DEFAULT_TIMESTAMP,
      updatedAt: DEFAULT_TIMESTAMP,
      canonicalPath: '/profiles/@artist',
      picture: { id: 'asset_a' },
    });
    expect(byHandle.body.data.profileByHandle).toEqual({
      profile: { id: 'profile_a' },
      requestedHandle: 'ARTIST',
      isAlias: false,
      canonicalHandle: 'artist',
    });
    expect(gateway.inbound.calls).toContainEqual({ operation: 'profile', input: 'profile_a' });
    expect(gateway.inbound.calls).toContainEqual({ operation: 'profileByHandle', input: 'ARTIST' });
  });

  it('preserves null missing records and absent Profile pictures', async () => {
    const gateway = await graphql.controlled();
    gateway.givenWallpaper(null).givenProfile(null);

    gateway.expectNullField(await gateway.getWallpaper('wlpr_missing'), 'getWallpaper');
    gateway.expectNullField(await gateway.getProfile('missing'), 'profile');
    gateway.expectNullField(await gateway.getProfileByHandle('missing'), 'profileByHandle');

    gateway.givenProfile({ ...sampleGraphqlProfile, pictureAssetId: null });
    expect(
      (await gateway.getProfile('profile_a', { fields: 'pictureId' })).body.data.profile.picture
    ).toBeNull();
  });

  it('translates alias resolution without exposing the private alias list', async () => {
    const gateway = await graphql.controlled();
    gateway.givenProfile({
      ...sampleGraphqlProfile,
      aliases: [{ handle: 'former', claimGeneration: 2 }],
    });

    const response = await gateway.getProfileByHandle('FoRmEr', { fields: 'resolution' });

    const data = gateway.expectNoErrors(response);
    expect(data.profileByHandle).toEqual({
      requestedHandle: 'FoRmEr',
      isAlias: true,
      canonicalHandle: 'artist',
      profile: {
        id: 'profile_a',
        version: 1,
        handle: 'artist',
        canonicalPath: '/profiles/@artist',
        picture: { id: 'asset_a' },
      },
    });
    const enumeration = await gateway.query('{ profile(id:"profile_a") { aliases } }');
    expect(enumeration.body.errors[0].message).toContain('Cannot query field "aliases"');
  });

  it('translates Profile discovery into its capability request and public connection', async () => {
    const gateway = await graphql.controlled();

    const response = await gateway.searchProfiles({
      query: ' @Aurora ',
      first: 2,
      after: 'cursor',
      fields: 'page',
    });

    const data = gateway.expectNoErrors(response);
    expect(gateway.inbound.calls).toEqual([
      { operation: 'searchProfiles', input: { query: ' @Aurora ', first: 2, after: 'cursor' } },
    ]);
    expect(data.searchProfiles).toEqual({
      edges: [
        {
          node: {
            id: 'profile_a',
            version: 1,
            handle: 'artist',
            displayName: 'Artist',
            canonicalPath: '/profiles/@artist',
            picture: { id: 'asset_a' },
          },
        },
      ],
      pageInfo: sampleGraphqlPage.pageInfo,
    });
  });

  it('normalizes nullable Profile pagination to the capability defaults', async () => {
    const gateway = await graphql.controlled();

    const response = await gateway.searchProfiles({ query: 'a', first: null, after: null });

    gateway.expectNoErrors(response);
    expect(gateway.inbound.calls).toEqual([
      { operation: 'searchProfiles', input: { query: 'a', first: undefined, after: undefined } },
    ]);
  });

  it.each([
    [new CatalogueUnavailable({ cause: 'private search failure' }), 'SERVICE_UNAVAILABLE'],
    [{ _tag: 'InvalidCursor' }, 'INVALID_CURSOR'],
    [{ _tag: 'InvalidSearch', reason: 'Profile query is invalid' }, 'BAD_USER_INPUT'],
  ] as const)('translates Profile discovery outcome %j', async (outcome, code) => {
    const gateway = await graphql.controlled();
    gateway.givenProfileSearchOutcome(outcome);

    const response = await gateway.searchProfiles({ query: 'a' });

    gateway.expectError(response, code, { nullData: true });
    expect(JSON.stringify(response)).not.toContain('private search failure');
  });

  it('scopes nested wallpaper reads to the resolved Profile', async () => {
    const gateway = await graphql.controlled();

    const response = await gateway.getProfileWallpapers('profile_a', { first: 2, after: 'next' });

    gateway.expectNoErrors(response);
    expect(gateway.inbound.calls).toContainEqual({
      operation: 'search',
      input: { profileId: 'profile_a', first: 2, after: 'next' },
    });
  });

  it('batches contributor reads and preserves missing slots and duplicates', async () => {
    const gateway = await graphql.controlled();
    gateway
      .givenSearchOutcome({
        _tag: 'Found',
        value: {
          ...sampleGraphqlPage,
          wallpapers: [
            sampleGraphqlWallpaper,
            { ...sampleGraphqlWallpaper, wallpaperId: 'wlpr_b', profileId: 'missing' },
            { ...sampleGraphqlWallpaper, wallpaperId: 'wlpr_c' },
          ],
        },
      })
      .givenBatchProfiles([sampleGraphqlProfile, null, sampleGraphqlProfile]);

    const response = await gateway.browseWallpapers({ fields: 'withProfile' });

    const data = gateway.expectNoErrors(response);
    expect(
      data.searchWallpapers.edges.map((edge: { node: { profile: unknown } }) => edge.node.profile)
    ).toEqual([{ id: 'profile_a' }, null, { id: 'profile_a' }]);
    expect(gateway.inbound.calls.filter((call) => call.operation === 'profiles')).toEqual([
      { operation: 'profiles', input: ['profile_a', 'missing', 'profile_a'] },
    ]);
  });
});
