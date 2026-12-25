import { readFile, writeFile } from 'node:fs/promises';
import { z } from 'zod';

const schema = z
  .object({
    reconciledAt: z.string().datetime(),
    unowned: z.array(z.string()),
    unrecorded: z.array(z.string()),
  })
  .strict();

/** Names the files that a reconciliation left alone. purge-unowned removes only the unowned ones. */
export const reconciliationReport = {
  write: (
    path: string,
    files: { readonly unowned: readonly string[]; readonly unrecorded: readonly string[] }
  ) =>
    writeFile(
      path,
      `${JSON.stringify({ reconciledAt: new Date().toISOString(), ...files }, null, 2)}\n`,
      { mode: 0o600 }
    ),
  read: async (path: string) => schema.parse(JSON.parse(await readFile(path, 'utf8'))),
};

const measuredSchema = z.object({ measured: z.array(z.string().min(1).max(256)) }).strict();
/** Color Extractor's own list, which fails to parse unless it is complete. */
export const measuredAssets = async (path: string) =>
  measuredSchema.parse(JSON.parse(await readFile(path, 'utf8')));
