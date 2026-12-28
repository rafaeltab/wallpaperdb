import { defineConfig } from 'drizzle-kit';

const url = process.env.DATABASE_URL;
// `generate` compares the schema with the snapshots and never connects. Every other command does.
if (url === undefined && process.argv[2] !== 'generate')
  throw new Error('DATABASE_URL environment variable is required');

export default defineConfig({
  schema: './src/db/schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
  ...(url === undefined ? {} : { dbCredentials: { url } }),
});
