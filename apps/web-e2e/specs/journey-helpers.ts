import { expect, type Page } from "@playwright/test";

/** Waits until Asset has inspected the upload and the public catalogue knows what it can deliver. */
export async function waitForWallpaper(page: Page, wallpaperId: string) {
  await expect
    .poll(
      async () => {
        const response = await page.request.post("/gateway/graphql", {
          data: {
            query:
              "query($id:ID!){getWallpaper(wallpaperId:$id){asset{capabilities{kind}}}}",
            variables: { id: wallpaperId },
          },
        });
        expect(response.ok()).toBe(true);
        const body = await response.json();
        expect(body.errors).toBeUndefined();
        return body.data.getWallpaper?.asset.capabilities.map(
          ({ kind }: { kind: string }) => kind,
        );
      },
      {
        message: "the upload and its Renditions reach the public catalogue",
        timeout: 90000,
      },
    )
    .toContain("QUALIFIED");
}

interface CatalogueQuery {
  query: string;
  variables: Record<string, unknown>;
}

/** Search pagination supports one color or the exact query captured from the UI. */
export async function waitForCataloguePage(
  page: Page,
  wallpaperId: string,
  search?: string | CatalogueQuery,
  profileId?: string,
) {
  const color = typeof search === "string" ? search : undefined;
  const catalogue =
    typeof search === "object"
      ? search
      : {
          query: `query BrowserCatalogue($after:String,$filter:WallpaperFilter,$sort:WallpaperSort) {
      searchWallpapers(filter:$filter,sort:$sort,first:20,after:$after) {
        edges { node { wallpaperId } } pageInfo { hasNextPage endCursor }
      }
    }`,
          variables: {
            filter: profileId ? { profileId } : undefined,
            sort: color
              ? {
                  color: {
                    mode: "VIBE",
                    quality: "FAVORITE",
                    targets: [{ color }],
                  },
                }
              : undefined,
          },
        };
  let matchingCursor: string | undefined;
  await expect
    .poll(
      async () => {
        let after: string | undefined;
        do {
          const response = await page.request.post("/gateway/graphql", {
            data: {
              query: catalogue.query,
              variables: { ...catalogue.variables, after: after ?? null },
            },
          });
          expect(response.ok()).toBe(true);
          const body = await response.json();
          expect(body.errors).toBeUndefined();
          const results = body.data.searchWallpapers;
          if (
            results.edges.some(
              (edge: { node: { wallpaperId: string } }) =>
                edge.node.wallpaperId === wallpaperId,
            )
          ) {
            matchingCursor = after;
            return true;
          }
          after = results.pageInfo.hasNextPage
            ? results.pageInfo.endCursor
            : undefined;
        } while (after);
        return false;
      },
      {
        message:
          color || typeof search === "object"
            ? "the fresh upload participates in ranked catalogue results"
            : "the fresh upload reaches catalogue search",
        timeout: 60000,
      },
    )
    .toBe(true);
  return matchingCursor;
}
