import { afterEach, describe, expect, it } from 'vitest';
import { profilePictureHdr } from '../src/adapters/opensearch/index.js';
import { buildAssetSnapshot } from './dsl/domain/assets.js';
import { graphqlGateway } from './dsl/graphql.js';
import { sampleGraphqlProfile } from './dsl/protocols/graphql-protocol.js';
import { drivenAdapterUnitTests, drivingAdapterUnitTests } from './helpers/tags.js';

afterEach(graphqlGateway.closeAll);

describe('profilePictureHdr', drivenAdapterUnitTests, () => {
  it('extracts qualified still HDR format, motion, and gamut', () => {
    const snapshot = buildAssetSnapshot({
      capabilities: [
        {
          kind: 'qualified',
          format: 'webp',
          motion: 'static',
          range: 'sdr',
          gamut: 'srgb',
          depth: { kind: 'single', bits: 8 },
          alpha: 'opaque',
          coverage: [{ nativeIndex: 0, limitsIndex: 0 }],
        },
        {
          kind: 'qualified',
          format: 'avif',
          motion: 'static',
          range: 'hdr',
          gamut: 'p3',
          depth: { kind: 'single', bits: 10 },
          alpha: 'opaque',
          coverage: [{ nativeIndex: 0, limitsIndex: 0 }],
        },
      ],
    });

    expect(profilePictureHdr(snapshot)).toEqual({ format: 'avif', motion: 'static', gamut: 'p3' });
  });

  it('prefers animated motion when the picture is animated and refuses still-only HDR for animations', () => {
    const animatedHdr = buildAssetSnapshot({
      capabilities: [
        {
          kind: 'qualified',
          format: 'avif',
          motion: 'static',
          range: 'hdr',
          gamut: 'rec2020',
          depth: { kind: 'single', bits: 10 },
          alpha: 'fractional',
          coverage: [{ nativeIndex: 0, limitsIndex: 0 }],
        },
        {
          kind: 'qualified',
          format: 'avif',
          motion: 'animated',
          range: 'hdr',
          gamut: 'rec2020',
          depth: { kind: 'single', bits: 10 },
          alpha: 'fractional',
          coverage: [{ nativeIndex: 0, limitsIndex: 0 }],
        },
      ],
    });
    expect(profilePictureHdr(animatedHdr)).toEqual({
      format: 'avif',
      motion: 'animated',
      gamut: 'rec2020',
    });

    const stillOnlyForAnimated = buildAssetSnapshot({
      capabilities: [
        {
          kind: 'original-only',
          format: 'avif',
          motion: 'animated',
          range: 'hdr',
          gamut: 'rec2020',
          depth: { kind: 'single', bits: 10 },
          alpha: 'fractional',
          coverage: [{ nativeIndex: 0, limitsIndex: null }],
        },
        {
          kind: 'qualified',
          format: 'avif',
          motion: 'static',
          range: 'hdr',
          gamut: 'rec2020',
          depth: { kind: 'single', bits: 10 },
          alpha: 'fractional',
          coverage: [{ nativeIndex: 0, limitsIndex: 0 }],
        },
      ],
    });
    expect(profilePictureHdr(stillOnlyForAnimated)).toBeUndefined();
  });

  it('returns undefined for SDR, original-only HDR, terminal, or absent snapshots', () => {
    expect(profilePictureHdr(undefined)).toBeUndefined();
    expect(profilePictureHdr(buildAssetSnapshot({ terminal: true }))).toBeUndefined();
    expect(
      profilePictureHdr(
        buildAssetSnapshot({
          capabilities: [
            {
              kind: 'qualified',
              format: 'webp',
              motion: 'static',
              range: 'sdr',
              gamut: 'srgb',
              depth: { kind: 'single', bits: 8 },
              alpha: 'opaque',
              coverage: [{ nativeIndex: 0, limitsIndex: 0 }],
            },
          ],
        })
      )
    ).toBeUndefined();
    expect(
      profilePictureHdr(
        buildAssetSnapshot({
          capabilities: [
            {
              kind: 'original-only',
              format: 'avif',
              motion: 'static',
              range: 'hdr',
              gamut: 'rec2020',
              depth: { kind: 'single', bits: 10 },
              alpha: 'opaque',
              coverage: [{ nativeIndex: 0, limitsIndex: null }],
            },
          ],
        })
      )
    ).toBeUndefined();
  });
});

describe('Profile picture HDR GraphQL contract', drivingAdapterUnitTests, () => {
  it('exposes compact qualified HDR facts on Profile picture projections and null for SDR', async () => {
    const gateway = await graphqlGateway.controlled();
    const hdrProfile = {
      ...sampleGraphqlProfile,
      pictureAssetId: 'asset_hdr',
      pictureHdr: { format: 'avif' as const, motion: 'static' as const, gamut: 'rec2020' as const },
    };
    gateway
      .givenProfile(hdrProfile)
      .givenBatchProfiles([hdrProfile])
      .givenProfileSearchOutcome({
        _tag: 'Found',
        value: {
          profiles: [hdrProfile],
          pageInfo: {
            hasNextPage: false,
            hasPreviousPage: false,
            startCursor: null,
            endCursor: null,
          },
        },
      });

    const response = await gateway.query(`{
      profile(id:"profile_a") { picture { id hdr { format motion gamut } } }
      profileByHandle(handle:"artist") { profile { picture { id hdr { format motion gamut } } } }
      searchProfiles(query:"artist", first:50) { edges { node { id version handle displayName canonicalPath picture { id hdr { format motion gamut } } } } }
      getWallpaper(wallpaperId:"wlpr_a") { profile { picture { id hdr { format motion gamut } } } }
    }`);
    const data = gateway.expectNoErrors(response);
    const expected = {
      id: 'asset_hdr',
      hdr: { format: 'AVIF', motion: 'STATIC', gamut: 'REC2020' },
    };
    expect(data.profile.picture).toEqual(expected);
    expect(data.profileByHandle.profile.picture).toEqual(expected);
    expect(data.searchProfiles.edges[0].node.picture).toEqual(expected);
    expect(data.getWallpaper.profile.picture).toEqual(expected);

    gateway.givenProfile({ ...sampleGraphqlProfile, pictureAssetId: 'asset_sdr' });
    const sdr = await gateway.getProfile('profile_a', 'picture { id hdr { format motion gamut } }');
    expect(sdr.body.data.profile.picture).toEqual({ id: 'asset_sdr', hdr: null });

    gateway.givenProfile({ ...sampleGraphqlProfile, pictureAssetId: 'pic_legacy' });
    const legacy = await gateway.getProfile('profile_a', 'picture { id }');
    expect(legacy.body.data.profile.picture).toBeNull();

    const retiredField = await gateway.getProfile('profile_a', 'picture { url }');
    expect(retiredField.body.errors[0].message).toContain(
      'Cannot query field "url" on type "ProfilePicture"'
    );
  });
});
