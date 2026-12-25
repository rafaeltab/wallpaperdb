import { z } from 'zod';
import { startOwnerProcess } from './owner-process.js';

const published = z.array(
  z.object({
    wallpaperId: z.string(),
    assetId: z.string(),
    initialAnalysisSourceId: z.string(),
    publishedAt: z.string(),
  })
);

/** Wallpaper with its real capabilities, database, backfill route and contributor erasure. */
export async function startWallpaperApplication(settings: {
  databaseUrl: string;
  natsUrl: string;
  token: string;
}) {
  const { url, stop } = await startOwnerProcess('wallpaper', 'wallpaper-owner-server', {
    WALLPAPER_OWNER_DATABASE_URL: settings.databaseUrl,
    WALLPAPER_OWNER_NATS_URL: settings.natsUrl,
    WALLPAPER_OWNER_BACKFILL_TOKEN: settings.token,
  });
  async function command(path: string, body: object) {
    const response = await fetch(`${url}/test/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`Wallpaper refused ${path}: ${await response.text()}`);
    return response.json();
  }
  return {
    url,
    stop,
    publish: async (contributorId: string, count: number) =>
      published.parse(await command('publish', { contributorId, count })),
    /** Sends the events of what an EraseContributor command deleted. */
    sendEvents: () => command('send-events', {}),
    delete: (wallpaperId: string) => command('delete', { wallpaperId }),
  };
}
