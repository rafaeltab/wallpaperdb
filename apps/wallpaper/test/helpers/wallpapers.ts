import { Effect } from 'effect';
import {
  type Creator,
  WorkflowStore,
  type WorkflowTrace,
} from '../../src/capabilities/creation/index.js';

/** Creates a Wallpaper for a contributor who isn't erased. */
export const beginWallpaper = (owner: Creator, key: string, trace?: WorkflowTrace) =>
  WorkflowStore.use((store) => store.begin(owner, key, trace)).pipe(
    Effect.flatMap((begun) =>
      begun === 'contributor-erased'
        ? Effect.die('Unexpected erased contributor')
        : Effect.succeed(begun)
    )
  );
