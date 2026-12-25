import { readdirSync, readFileSync } from 'node:fs';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import postgres from 'postgres';
import { expect, it } from 'vitest';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const saga = '0019_';
const ledger = '0020_';

it(
  'gives erasures from before the saga a receipt, a command for each service and a due ledger entry',
  drivenAdapterIntegrationTests,
  async () => {
    const database = await new PostgreSqlContainer('postgres:16-alpine').start();
    const sql = postgres(database.getConnectionUri(), { onnotice: () => {} });
    try {
      const directory = new URL('../drizzle/', import.meta.url);
      const migrate = async (select: (name: string) => boolean) => {
        for (const name of readdirSync(directory)
          .filter((name) => name.endsWith('.sql') && select(name))
          .sort())
          await sql.unsafe(readFileSync(new URL(name, directory), 'utf8'));
      };
      await migrate((name) => name < saga);
      await sql`insert into profile_erasures (profile_id, next_attempt_at, expires_at) values
        ('waiting-for-clerk', now(), null), ('gone-from-clerk', now(), now() + interval '1 day')`;

      await migrate((name) => name.startsWith(saga));

      expect(
        await sql`select profile_id, identity_deleted, completed_at, deleted_wallpapers, assets_withdrawn
          from profile_erasures join erasure_receipts on erasure_receipts.id = receipt_id
          order by profile_id`
      ).toEqual(
        [
          { profile_id: 'gone-from-clerk', identity_deleted: true },
          { profile_id: 'waiting-for-clerk', identity_deleted: false },
        ].map((row) => ({
          ...row,
          completed_at: null,
          deleted_wallpapers: null,
          assets_withdrawn: false,
        }))
      );
      const commands = await sql<
        { id: string; profile_id: string; target: string; attempts: number; due: boolean }[]
      >`select id, profile_id, target, attempts, next_attempt_at <= now() as due
        from erasure_commands order by profile_id, target`;
      expect(commands).toEqual(
        ['gone-from-clerk', 'waiting-for-clerk'].flatMap((profile_id) =>
          ['assets', 'wallpapers'].map((target) => ({
            id: expect.stringMatching(/^erase_[0-9a-f-]{36}$/),
            profile_id,
            target,
            attempts: 0,
            due: true,
          }))
        )
      );
      expect(new Set(commands.map(({ id }) => id)).size).toBe(4);

      await migrate((name) => name.startsWith(ledger));

      // Without a recorded entry no command goes out, so an open erasure enters the ledger first.
      expect(
        await sql`select profile_id, recorded_at, ledger_due_at <= now() as due,
            started_at = expires_at - interval '14 days' as from_fence
          from profile_erasures order by profile_id`
      ).toEqual([
        { profile_id: 'gone-from-clerk', recorded_at: null, due: true, from_fence: true },
        { profile_id: 'waiting-for-clerk', recorded_at: null, due: true, from_fence: null },
      ]);
    } finally {
      await sql.end();
      await database.stop();
    }
  }
);
