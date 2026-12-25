import { afterEach, describe, expect, it } from 'vitest';
import { profilePictureHdr } from '../src/adapters/opensearch/index.js';
import type { AssetSnapshot } from '../src/capabilities/projection/index.js';
import { closeApplications, profile, setup } from './helpers/graphql.js';
import { drivenAdapterUnitTests, drivingAdapterUnitTests } from './helpers/tags.js';

afterEach(closeApplications);

const limits: AssetSnapshot['limits'] = [
  {
    maxWidth: 7680,
    maxHeight: 7680,
    maxPixels: 33177600,
    maxAnimationFrames: 10000,
    maxAnimationPixels: 50000000,
    maxOutputBytes: 67108864,
    fits: ['inside', 'contain', 'cover', 'fill'],
  },
];

function snapshot(capabilities: AssetSnapshot['capabilities'], terminal = false): AssetSnapshot {
  return {
    assetId: 'asset_pic',
    revision: '1',
    terminal,
    nativeCoverage: terminal ? [] : [{ width: 512, height: 512 }],
    limits: terminal ? [] : limits,
    capabilities: terminal ? [] : capabilities,
  };
}

describe('profilePictureHdr', drivenAdapterUnitTests, () => {
  it('extracts qualified still HDR format, motion, and gamut', () => {
    expect(
      profilePictureHdr(
        snapshot([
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
        ])
      )
    ).toEqual({ format: 'avif', motion: 'static', gamut: 'p3' });
  });

  it('prefers animated motion when the picture is animated and refuses still-only HDR for animations', () => {
    expect(
      profilePictureHdr(
        snapshot([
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
        ])
      )
    ).toEqual({ format: 'avif', motion: 'animated', gamut: 'rec2020' });

    expect(
      profilePictureHdr(
        snapshot([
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
        ])
      )
    ).toBeUndefined();
  });

  it('returns undefined for SDR, original-only HDR, terminal, or absent snapshots', () => {
    expect(profilePictureHdr(undefined)).toBeUndefined();
    expect(profilePictureHdr(snapshot([], true))).toBeUndefined();
    expect(
      profilePictureHdr(
        snapshot([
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
        ])
      )
    ).toBeUndefined();
    expect(
      profilePictureHdr(
        snapshot([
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
        ])
      )
    ).toBeUndefined();
  });
});

describe('Profile picture HDR GraphQL contract', drivingAdapterUnitTests, () => {
  it('exposes compact qualified HDR facts on Profile picture projections and null for SDR', async () => {
    const { query, inbound } = await setup();
    inbound.profileOutcome = {
      ...profile,
      pictureAssetId: 'asset_hdr',
      pictureHdr: { format: 'avif', motion: 'static', gamut: 'rec2020' },
    };
    inbound.batchOutcome = [inbound.profileOutcome];
    inbound.profileSearchOutcome = {
      _tag: 'Found',
      value: {
        profiles: [inbound.profileOutcome],
        pageInfo: {
          hasNextPage: false,
          hasPreviousPage: false,
          startCursor: null,
          endCursor: null,
        },
      },
    };
    const response = await query(`{
      profile(id:"profile_a") { picture { id hdr { format motion gamut } } }
      profileByHandle(handle:"artist") { profile { picture { id hdr { format motion gamut } } } }
      searchProfiles(query:"artist", first:50) { edges { node { id version handle displayName canonicalPath picture { id hdr { format motion gamut } } } } }
      getWallpaper(wallpaperId:"wlpr_a") { profile { picture { id hdr { format motion gamut } } } }
    }`);
    expect(response.body.errors).toBeUndefined();
    const expected = {
      id: 'asset_hdr',
      hdr: { format: 'AVIF', motion: 'STATIC', gamut: 'REC2020' },
    };
    expect(response.body.data.profile.picture).toEqual(expected);
    expect(response.body.data.profileByHandle.profile.picture).toEqual(expected);
    expect(response.body.data.searchProfiles.edges[0].node.picture).toEqual(expected);
    expect(response.body.data.getWallpaper.profile.picture).toEqual(expected);

    inbound.profileOutcome = { ...profile, pictureAssetId: 'asset_sdr' };
    expect(
      (await query('{ profile(id:"profile_a") { picture { id hdr { format motion gamut } } } }'))
        .body.data.profile.picture
    ).toEqual({ id: 'asset_sdr', hdr: null });

    inbound.profileOutcome = { ...profile, pictureAssetId: 'pic_legacy' };
    expect(
      (await query('{ profile(id:"profile_a") { picture { id } } }')).body.data.profile.picture
    ).toBeNull();

    const retiredField = await query('{ profile(id:"profile_a") { picture { url } } }');
    expect(retiredField.body.errors[0].message).toContain(
      'Cannot query field "url" on type "ProfilePicture"'
    );
  });
});
