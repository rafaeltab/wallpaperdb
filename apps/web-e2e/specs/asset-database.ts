import pg from "pg";

/**
 * Fault injection into the Asset service's database for the bulk generation failure journey.
 *
 * No uploadable input makes generation fail terminally, and accepting a Source already settles
 * its Asset's targets before any plan. This helper is the only place a journey reads or writes
 * Asset tables: it makes one Asset new work for a bulk run again, and makes its stored Source
 * bytes disagree with their recorded digest, as storage corruption does. Generation then fails
 * through the real per-Asset path and quarantines.
 */
export async function withAssetDatabase<A>(
  use: (database: {
    readonly generationSettled: (assetId: string) => Promise<boolean>;
    readonly corruptForGeneration: (assetId: string) => Promise<void>;
  }) => Promise<A>,
) {
  const client = new pg.Client({
    host: "localhost",
    port: Number(process.env.POSTGRES_HOST_PORT ?? "5432"),
    user: process.env.POSTGRES_USER ?? "wallpaperdb",
    password: process.env.POSTGRES_PASSWORD ?? "wallpaperdb",
    database: "wallpaperdb_media",
  });
  await client.connect();
  try {
    return await use({
      generationSettled: async (assetId) => {
        const { rows } = await client.query<{ status: string }>(
          "SELECT status FROM materialization_jobs WHERE asset_id = $1",
          [assetId],
        );
        return ["completed", "quarantined"].includes(rows[0]?.status ?? "");
      },
      corruptForGeneration: async (assetId) => {
        await client.query("BEGIN");
        await client.query(
          "DELETE FROM materialization_outcomes WHERE asset_id = $1",
          [assetId],
        );
        await client.query(
          `UPDATE asset_source_state SET state = jsonb_set(state, '{sources}', (
             SELECT jsonb_agg(jsonb_set(source, '{facts,digest}', to_jsonb(repeat('0', 64))))
             FROM jsonb_array_elements(state->'sources') AS source))
           WHERE asset_id = $1`,
          [assetId],
        );
        await client.query("COMMIT");
      },
    });
  } finally {
    await client.end();
  }
}
