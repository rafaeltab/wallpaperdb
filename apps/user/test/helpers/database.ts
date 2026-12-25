import type postgres from 'postgres';

/** Every row of every table, so that a table added later is searched too. */
export async function rowsContaining(sql: ReturnType<typeof postgres>, value: string) {
  const tables = await sql<{ name: string }[]>`
    select table_name as name from information_schema.tables where table_schema = 'public'`;
  const found: Record<string, number> = {};
  for (const { name } of tables) {
    const [row] = await sql<{ count: number }[]>`
      select count(*)::int as count from ${sql(name)} t where t::text like ${`%${value}%`}`;
    if (row?.count) found[name] = row.count;
  }
  return found;
}
