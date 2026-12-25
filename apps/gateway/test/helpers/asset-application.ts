import { startOwnerProcess } from './owner-process.js';

/** Asset with its real stores, database and backfill route. */
export async function startAssetApplication(settings: {
  databaseUrl: string;
  natsUrl: string;
  token: string;
}) {
  const { url, controlUrl, stop } = await startOwnerProcess('asset', 'asset-owner-server', {
    ASSET_OWNER_DATABASE_URL: settings.databaseUrl,
    ASSET_OWNER_NATS_URL: settings.natsUrl,
    ASSET_OWNER_BACKFILL_TOKEN: settings.token,
  });
  async function command(path: string, body: object) {
    const response = await fetch(`${controlUrl}/test/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`Asset refused ${path}: ${await response.text()}`);
  }
  return {
    url,
    stop,
    /** Gives each new Asset its first Source, which announces the original only. */
    accept: (assetIds: readonly string[]) => command('accept', { assetIds }),
    /** Inspects every Source that waits for it, which announces qualified outputs. */
    inspect: () => command('inspect', {}),
    delete: (assetId: string) => command('delete', { assetId }),
  };
}
