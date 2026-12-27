import { it as effectIt } from '@effect/vitest';
import { Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'vitest';
import { admissionContract } from './dsl/contracts/admission-contract.js';
import { catalogueDomainContract } from './dsl/contracts/catalogue-domain-contract.js';
import { buildProfile } from './dsl/domain/catalogue.js';
import { gatewayDsl } from './dsl/index.js';
import { capabilityTests, drivingAdapterUnitTests } from './tags.js';

describe('Catalogue domain contract (in-process driver)', capabilityTests, () => {
  catalogueDomainContract(() => gatewayDsl.catalogue.inProcess());
});

describe('Catalogue domain contract (GraphQL/HTTP driver)', drivingAdapterUnitTests, () => {
  catalogueDomainContract(() => gatewayDsl.catalogue.overGraphql());
});

describe('Admission domain contract (HTTP driver)', drivingAdapterUnitTests, () => {
  admissionContract((options) => gatewayDsl.admission.overHttpDriver(options));
});

describe('In-process driver port-contract parity', capabilityTests, () => {
  effectIt.effect(
    'tombstones live wallpapers on terminal capability announcements and preserves ended-asset retention',
    () =>
      Effect.gen(function* () {
        const dsl = yield* gatewayDsl.catalogue.inProcessScoped();
        yield* dsl.publishWallpaper('wlpr_term', { assetId: 'asset_term' });
        yield* dsl.announceCapabilities('asset_term', '1');
        expect(yield* dsl.getWallpaper('wlpr_term')).not.toBeNull();

        expect(yield* dsl.announceCapabilities('asset_term', '2', 'terminal')).toEqual({
          _tag: 'Completed',
        });
        expect(yield* dsl.getWallpaper('wlpr_term')).toBeNull();

        yield* TestClock.adjust('14 days');
        expect(yield* dsl.sweepTombstones()).toBe(1);
        expect(yield* dsl.deleteWallpaper('wlpr_term', { assetId: 'asset_term' })).toEqual({
          _tag: 'Completed',
        });
        yield* TestClock.adjust('14 days');
        // Both the 14-day deletion tombstone and the original 28-day ended asset expire together.
        expect(yield* dsl.sweepTombstones()).toBe(2);
      })
  );

  it('enforces version and revision monotonicity for wallpapers, capabilities, and colors', async () => {
    const dsl = await gatewayDsl.catalogue.inProcess();
    dsl.expectCompleted(await dsl.publishWallpaper('wlpr_ver', { version: 2 }));
    expect(await dsl.publishWallpaper('wlpr_ver', { version: 2 })).toEqual({
      _tag: 'Ok',
      outcome: { _tag: 'Ignored' },
    });
    expect(await dsl.publishWallpaper('wlpr_ver', { version: 1 })).toEqual({
      _tag: 'Ok',
      outcome: { _tag: 'Ignored' },
    });

    dsl.expectCompleted(await dsl.announceCapabilities('asset_ver', '2'));
    expect(await dsl.announceCapabilities('asset_ver', '2')).toEqual({
      _tag: 'Ok',
      outcome: { _tag: 'Ignored' },
    });
    expect(await dsl.announceCapabilities('asset_ver', '1')).toEqual({
      _tag: 'Ok',
      outcome: { _tag: 'Ignored' },
    });

    dsl.expectCompleted(await dsl.measureColors('asset_ver', 'src_ver', { revision: 1 }));
    expect(await dsl.measureColors('asset_ver', 'src_ver', { revision: 1 })).toEqual({
      _tag: 'Ok',
      outcome: { _tag: 'Ignored' },
    });
    dsl.expectCompleted(await dsl.measureColors('asset_ver', 'src_ver', { revision: 2 }));
  });

  it('paginates mixed-case profile IDs and color-ranked wallpapers consistently', async () => {
    const dsl = await gatewayDsl.catalogue.inProcess();
    await dsl.publishProfile(buildProfile('a', 'case-a', { displayName: 'CaseMatch' }));
    await dsl.publishProfile(buildProfile('B', 'case-b', { displayName: 'CaseMatch' }));

    const firstProfiles = dsl.expectFoundProfiles(
      await dsl.searchProfiles({ query: 'CaseMatch', first: 1 })
    );
    const secondProfiles = dsl.expectFoundProfiles(
      await dsl.searchProfiles({
        query: 'CaseMatch',
        first: 1,
        after: firstProfiles.pageInfo.endCursor ?? '',
      })
    );
    expect([
      ...firstProfiles.profiles.map((p) => p.id),
      ...secondProfiles.profiles.map((p) => p.id),
    ]).toEqual(['B', 'a']);

    await dsl.publishDeliverableWallpaper('wlpr_col_a', {
      profileId: 'prof_col',
      assetId: 'asset_col_a',
      sourceId: 'src_col_a',
    });
    await dsl.publishDeliverableWallpaper('wlpr_col_b', {
      profileId: 'prof_col',
      assetId: 'asset_col_b',
      sourceId: 'src_col_b',
    });
    await dsl.measureColors('asset_col_a', 'src_col_a', { name: 'red' });
    await dsl.measureColors('asset_col_b', 'src_col_b', { name: 'red' });

    const colorQuery = { targets: [{ color: '#ff0000' }] };
    const firstColorPage = dsl.expectFoundWallpapers(
      await dsl.browseWallpapers({ profileId: 'prof_col', color: colorQuery, first: 1 })
    );
    const secondColorPage = dsl.expectFoundWallpapers(
      await dsl.browseWallpapers({
        profileId: 'prof_col',
        color: colorQuery,
        first: 1,
        after: firstColorPage.pageInfo.endCursor ?? '',
      })
    );
    expect([
      ...firstColorPage.wallpapers.map((w) => w.wallpaperId),
      ...secondColorPage.wallpapers.map((w) => w.wallpaperId),
    ]).toEqual(['wlpr_col_a', 'wlpr_col_b']);
  });
});
