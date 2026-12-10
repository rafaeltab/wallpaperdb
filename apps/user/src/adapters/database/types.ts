import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type * as schema from '../../db/schema.js';

export type DatabaseClient = NodePgDatabase<typeof schema>;
export type DatabaseTransaction = Parameters<Parameters<DatabaseClient['transaction']>[0]>[0];
export type DatabaseReader = Pick<DatabaseClient, 'query'>;
