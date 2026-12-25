import { Effect, Layer } from 'effect';
import { ErasureCommands, ErasureFailure } from '../../capabilities/erasure/index.js';
import { monitorDependency } from '../observations/index.js';

/** Without the workflow file there is no login for Wallpaper and Asset, so every erasure waits. */
export const unconfiguredErasureCommandsLayer = Layer.succeed(ErasureCommands, {
  send: ({ target }) =>
    Effect.logError('User erasure waits: USER_ASSET_WORKFLOW_FILE is not set', {
      cause: { category: 'configuration' },
    }).pipe(
      Effect.andThen(
        Effect.fail(new ErasureFailure({ operation: 'send-command', cause: 'unconfigured' }))
      ),
      monitorDependency(`erasure-${target}`)
    ),
});
