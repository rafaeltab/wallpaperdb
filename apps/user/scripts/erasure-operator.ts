import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Layer, ManagedRuntime } from 'effect';
import { z } from 'zod';
import { databaseLayer } from '../src/adapters/database/index.js';
import { erasureLedgerHistoryLayer, erasureStoreLayer } from '../src/adapters/erasure/index.js';
import {
  ErasureReplay,
  erasureReplayLayer,
  type ReplayOutcome,
} from '../src/capabilities/erasure/index.js';
import { type Config, loadConfig } from '../src/config.js';

const moment = z.string().datetime({ offset: true });

/** Trusted local operator entry point. It prints counts only, never a Profile ID. */
export async function runErasureOperator(
  args: readonly string[],
  config: Config
): Promise<ReplayOutcome> {
  const [command, option, value, ...extra] = args;
  const restoredTo = moment.safeParse(value);
  if (command !== 'replay' || option !== '--restored-to' || !restoredTo.success || extra.length)
    throw new Error(
      'Expected replay --restored-to <ISO 8601 time of the oldest restored database>'
    );
  const { attachmentWorkflow } = config;
  if (!attachmentWorkflow) throw new Error('User Asset workflow configuration is required');
  const { credential, natsUrl = config.natsUrl } = attachmentWorkflow.erasureLedger;
  const runtime = ManagedRuntime.make(
    erasureReplayLayer.pipe(
      Layer.provide(
        Layer.mergeAll(
          erasureStoreLayer.pipe(Layer.provide(databaseLayer({ databaseUrl: config.databaseUrl }))),
          erasureLedgerHistoryLayer({ ...credential, natsUrl })
        )
      )
    )
  );
  try {
    return await runtime.runPromise(
      ErasureReplay.use((replay) => replay.run(new Date(restoredTo.data)))
    );
  } finally {
    await runtime.dispose();
  }
}
if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const outcome = await runErasureOperator(process.argv.slice(2), loadConfig());
  process.stdout.write(`${JSON.stringify(outcome)}\n`);
  if (outcome._tag !== 'Replayed') process.exitCode = 1;
}
