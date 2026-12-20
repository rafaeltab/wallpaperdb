import pg from "pg";

/**
 * Fault injection into the Asset service's database for the bulk generation journeys.
 *
 * Accepting a Source already settles its Asset's targets before any plan, and small inputs
 * generate too fast to watch a file run. This helper is the only place a journey reads or writes
 * Asset tables. It makes one Asset new work for a bulk run again. It can make the Asset's stored
 * Source bytes disagree with their recorded digest, as storage corruption does, so generation
 * fails through the real per-Asset path and quarantines. It can also hold the Asset's per-Asset
 * generation as if a replica were still processing it, until the journey releases it to the real
 * per-Asset path.
 */
export async function withAssetDatabase<A>(
  use: (database: {
    readonly generationSettled: (assetId: string) => Promise<boolean>;
    readonly corruptForGeneration: (assetId: string) => Promise<void>;
    readonly holdGeneration: (assetId: string) => Promise<void>;
    readonly releaseGeneration: (assetId: string) => Promise<void>;
    readonly generations: (assetId: string) => Promise<number>;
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
      holdGeneration: async (assetId) => {
        await client.query("BEGIN");
        await client.query(
          "DELETE FROM materialization_outcomes WHERE asset_id = $1",
          [assetId],
        );
        // A held lease keeps the job running: scheduling it again only raises its generation.
        await client.query(
          `UPDATE materialization_jobs SET status = 'running', lease_id = 'e2e-hold', attempts = 0,
             available_at = now() + interval '1 hour'
           WHERE asset_id = $1`,
          [assetId],
        );
        await client.query("COMMIT");
      },
      releaseGeneration: async (assetId) => {
        await client.query(
          "UPDATE materialization_jobs SET lease_id = NULL, available_at = now() WHERE asset_id = $1 AND lease_id = 'e2e-hold'",
          [assetId],
        );
      },
      generations: async (assetId) => {
        const { rows } = await client.query<{ generation: number }>(
          "SELECT generation FROM materialization_jobs WHERE asset_id = $1",
          [assetId],
        );
        return rows[0]?.generation ?? 0;
      },
    });
  } finally {
    await client.end();
  }
}
