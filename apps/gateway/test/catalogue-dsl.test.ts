import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import type { Catalogue } from '../src/capabilities/catalogue/index.js';
import { buildProfile, buildWallpaper } from './dsl/domain/catalogue.js';
import { gatewayDsl } from './dsl/index.js';
import { CatalogueServiceQueries } from './dsl/protocols/catalogue-protocol.js';
import { EmptyCatalogue } from './dsl/protocols/http-fixture.js';
import { functionalDetailTests } from './tags.js';

describe('CatalogueDomainDsl write outcome assertions', functionalDetailTests, () => {
  it('explains why Completed and Ignored cannot be asserted on an Acknowledged write', async () => {
    const dsl = await gatewayDsl.catalogue.inProcess();
    const acknowledged = { _tag: 'Acknowledged' } as const;

    dsl.expectAcknowledged(acknowledged);
    expect(() => dsl.expectCompleted(acknowledged)).toThrow(
      /real stack only observes broker acknowledgement/
    );
    expect(() => dsl.expectIgnored(acknowledged)).toThrow(
      /real stack only observes broker acknowledgement/
    );
  });

  it('accepts matching projection outcomes and rejects mismatched ones', async () => {
    const dsl = await gatewayDsl.catalogue.inProcess();
    const completed = { _tag: 'Ok', outcome: { _tag: 'Completed' } } as const;
    const ignored = { _tag: 'Ok', outcome: { _tag: 'Ignored' } } as const;

    dsl.expectCompleted(completed);
    dsl.expectIgnored(ignored);
    expect(() => dsl.expectCompleted(ignored)).toThrow();
    expect(() => dsl.expectIgnored(completed)).toThrow();
  });
});

describe('CatalogueServiceQueries wallpaper pagination guard', functionalDetailTests, () => {
  it('fails fast when wallpaper pagination repeats rows under fresh cursors', async () => {
    const dsl = await gatewayDsl.catalogue.inProcess();
    dsl.driver.setWallpaperSearchResult(
      Array.from({ length: 51 }, (_, index) => ({
        wallpaper: buildWallpaper(`wlpr_${index}`),
        cursor: [`wlpr_${index}`],
      }))
    );

    await expect(dsl.browseWallpapersWithProfiles()).rejects.toThrow('did not advance');
  });

  it('fails fast when wallpaper pagination cycles cursors across fresh rows', async () => {
    let calls = 0;
    const cursors = ['page-a', 'page-b'];
    const empty = new EmptyCatalogue();
    const cyclingCatalogue: Catalogue = {
      searchProfiles: () => empty.searchProfiles(),
      wallpaper: () => empty.wallpaper(),
      profile: () => empty.profile(),
      profileByHandle: () => empty.profileByHandle(),
      search(query) {
        calls += 1;
        if (calls > 6) throw new Error('pagination loop kept repeating');
        const position = query.after === undefined ? -1 : cursors.indexOf(query.after);
        const endCursor = cursors[(position + 1) % cursors.length] ?? null;
        return Effect.succeed({
          _tag: 'Found' as const,
          value: {
            wallpapers: [buildWallpaper(`wlpr_${calls}`, { profileId: `p_${calls}` })],
            pageInfo: {
              hasNextPage: true,
              hasPreviousPage: query.after !== undefined,
              startCursor: endCursor,
              endCursor,
            },
          },
        });
      },
      profiles(ids) {
        return Effect.succeed(ids.map((id) => buildProfile(id)));
      },
    };
    const queries = new (class extends CatalogueServiceQueries {
      protected get catalogue() {
        return cyclingCatalogue;
      }
    })();

    await expect(queries.browseWallpapersWithProfiles()).rejects.toThrow('did not advance');
  });

  it('follows multiple advancing wallpaper pages with their contributor Profiles', async () => {
    const dsl = await gatewayDsl.catalogue.inProcess();
    dsl.driver.storeProfile(buildProfile('owner', 'owner', { displayName: 'Owner' }));
    for (let index = 0; index < 52; index++) {
      dsl.driver.storeWallpaper(
        buildWallpaper(`wlpr_${String(index).padStart(2, '0')}`, { profileId: 'owner' })
      );
    }

    const items = dsl.expectValue(await dsl.browseWallpapersWithProfiles());

    expect(items).toHaveLength(52);
    expect(items[0]).toMatchObject({ wallpaperId: 'wlpr_00', profile: { id: 'owner' } });
    expect(items[51]).toMatchObject({ wallpaperId: 'wlpr_51', profile: { id: 'owner' } });
  });
});
