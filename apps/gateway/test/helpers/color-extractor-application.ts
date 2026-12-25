import { startOwnerProcess } from './owner-process.js';

export interface MeasuredSource {
  readonly assetId: string;
  readonly sourceId: string;
  readonly image: 'red' | 'dark-red';
}

/** Color Extractor with its real analysis, database, events and backfill route. */
export async function startColorExtractor(settings: {
  databaseUrl: string;
  natsUrl: string;
  token: string;
}) {
  const { url, stop } = await startOwnerProcess('color-extractor', 'colors-owner-server', {
    COLORS_OWNER_DATABASE_URL: settings.databaseUrl,
    COLORS_OWNER_NATS_URL: settings.natsUrl,
    COLORS_OWNER_BACKFILL_TOKEN: settings.token,
  });
  return {
    url,
    stop,
    async measure(sources: readonly MeasuredSource[]) {
      const response = await fetch(`${url}/test/measure`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(sources),
      });
      if (!response.ok) throw new Error(`Color Extractor refused: ${await response.text()}`);
    },
  };
}
