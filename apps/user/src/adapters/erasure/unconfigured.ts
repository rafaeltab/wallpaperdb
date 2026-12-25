import { Effect, Layer } from 'effect';
import {
  ErasureCommands,
  ErasureFailure,
  ErasureLedger,
} from '../../capabilities/erasure/index.js';
import { monitorDependency } from '../observations/index.js';

/** Without the workflow file there is no login for the ledger, Wallpaper and Asset, so every erasure
 * waits. */
const waits = (operation: string) =>
  Effect.logError('User erasure waits: USER_ASSET_WORKFLOW_FILE is not set', {
    cause: { category: 'configuration' },
  }).pipe(Effect.andThen(Effect.fail(new ErasureFailure({ operation, cause: 'unconfigured' }))));

export const unconfiguredErasureLedgerLayer = Layer.succeed(ErasureLedger, {
  record: () => waits('record-entry').pipe(monitorDependency('erasure-ledger')),
});

export const unconfiguredErasureCommandsLayer = Layer.succeed(ErasureCommands, {
  send: ({ target }) => waits('send-command').pipe(monitorDependency(`erasure-${target}`)),
});
