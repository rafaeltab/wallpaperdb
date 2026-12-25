import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { type Effect, Layer, ManagedRuntime } from 'effect';
import { z } from 'zod';
import { recoverQuarantined } from '../src/adapters/events/index.js';
import { measurementRecordsLayer } from '../src/adapters/measurements/index.js';
import { DeletedAssets, deletedAssetsLayer } from '../src/capabilities/analysis/index.js';
import { type Config, loadConfig } from '../src/config.js';

const usage =
  'Usage: operator recover --sequence <quarantine sequence> | measured-assets | forget-assets --ended <file>';
const answer = z
  .object({
    owner: z.enum(['asset', 'wallpaper']),
    ended: z.array(z.string().min(1).max(256)),
  })
  .strict();

/** One answer of each owner per line. A missing or cut-off answer stops the operator, because the
 * deleted data it should have named would stay unnoticed. */
async function readAnswers(path: string) {
  const answers = (await readFile(path, 'utf8'))
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => answer.parse(JSON.parse(line)));
  if (
    answers
      .map(({ owner }) => owner)
      .sort()
      .join() !== 'asset,wallpaper'
  )
    throw new Error('Expected one answer of Asset and one of Wallpaper');
  return [...new Set(answers.flatMap(({ ended }) => ended))];
}
async function usingDeletedAssets<A, E>(
  { analysis }: Config,
  use: (assets: DeletedAssets) => Effect.Effect<A, E>
) {
  const runtime = ManagedRuntime.make(
    deletedAssetsLayer.pipe(
      Layer.provide(measurementRecordsLayer({ databaseUrl: analysis.databaseUrl }))
    )
  );
  try {
    return await runtime.runPromise(DeletedAssets.use(use));
  } finally {
    await runtime.dispose();
  }
}

/** Trusted local operator entry point. */
export async function runOperator(args: readonly string[], config: Config) {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: { sequence: { type: 'string' }, ended: { type: 'string' } },
  });
  const [mode, ...extra] = positionals;
  if (extra.length) throw new Error(usage);
  if (mode === 'measured-assets')
    return { measured: await usingDeletedAssets(config, (assets) => assets.measured()) };
  if (mode === 'forget-assets' && values.ended) {
    const ended = await readAnswers(values.ended);
    return { forgotten: await usingDeletedAssets(config, (assets) => assets.forget(ended)) };
  }
  const sequence = Number(values.sequence);
  if (mode !== 'recover' || !Number.isSafeInteger(sequence) || sequence < 1) throw new Error(usage);
  return recoverQuarantined({
    url: config.natsUrl,
    streams: { asset: config.assetStream, wallpaper: config.natsStream },
    sequence,
  });
}
if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url))
  runOperator(process.argv.slice(2), loadConfig()).then(
    (result) => process.stdout.write(`${JSON.stringify(result)}\n`),
    (error: unknown) => {
      process.stderr.write(`Color Extractor operator action failed: ${String(error)}\n`);
      process.exitCode = 1;
    }
  );
