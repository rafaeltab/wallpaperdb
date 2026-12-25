import { randomUUID } from "node:crypto";

import type { Page } from "@playwright/test";
import { connect } from "nats";

/**
 * Stands in for issue #458, which makes a published Wallpaper visible in the Catalogue. It
 * announces the Wallpaper through the retained upload and Variant events, and serves its card
 * image from the Asset's real public URL. The upload claims to be a video, so the legacy color and
 * Variant pipelines skip it: colors can only come from the Asset's first Default Source.
 */
export async function withLegacyCatalogueEntries<A>(
  page: Page,
  use: (events: {
    readonly show: (wallpaper: {
      readonly wallpaperId: string;
      readonly assetId: string;
      readonly ownerId: string;
    }) => Promise<void>;
    /** How many analysis inputs Asset has ever published. */
    readonly analysisInputs: () => Promise<number>;
  }) => Promise<A>,
) {
  const connection = await connect({
    servers: `localhost:${process.env.NATS_HOST_PORT ?? "4222"}`,
  });
  try {
    const stream = connection.jetstream();
    const manager = await connection.jetstreamManager();
    return await use({
      show: async ({ wallpaperId, assetId, ownerId }) => {
        const timestamp = new Date().toISOString();
        const size = { width: 1280, height: 720, aspectRatio: 16 / 9 };
        const publish = (eventType: string, fact: object) =>
          stream.publish(
            eventType,
            JSON.stringify({
              eventId: randomUUID(),
              eventType,
              timestamp,
              ...fact,
            }),
          );
        await publish("wallpaper.uploaded", {
          wallpaper: {
            id: wallpaperId,
            userId: ownerId,
            fileType: "video",
            mimeType: "video/mp4",
            fileSizeBytes: 1,
            ...size,
            uploadedAt: timestamp,
            storageKey: `${wallpaperId}/stand-in`,
            storageBucket: "wallpapers",
            originalFilename: "stand-in.mp4",
          },
        });
        await publish("wallpaper.variant.available", {
          variant: {
            wallpaperId,
            ...size,
            format: "image/png",
            fileSizeBytes: 1,
            createdAt: timestamp,
          },
        });
        await page.route(
          (url) => url.pathname === `/asset/wallpapers/${wallpaperId}`,
          async (route) =>
            route.fulfill({
              response: await page.request.get(
                `/asset/assets/${assetId}?w=256&format=png`,
              ),
            }),
        );
      },
      analysisInputs: async () =>
        (
          await manager.streams.info("ASSET", {
            subjects_filter: "asset.analysis-input.accepted",
          })
        ).state.subjects?.["asset.analysis-input.accepted"] ?? 0,
    });
  } finally {
    // A card image can still be loading when the journey ends.
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await connection.close();
  }
}
